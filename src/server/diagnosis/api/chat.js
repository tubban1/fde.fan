import { query } from '../db.js';
import { extractDiagnosisProfile, extractDiagnosisProfileLocally } from '../diagnosis_extract.js';
import { formatErrorForLog } from '../safe_error.js';
import { ensureDiagnosisRuntimeSchema } from '../diagnosis_schema.js';
import { formatDiagnosisGoalPrompt, getDiagnosisGoalDefinition } from '../diagnosis_goal.js';
import { extractStreamTextFromJson, streamText, generateText } from '../text_model_provider.js';
import { extractProjectFacts, projectChatPrompts } from '../project_diagnosis.js';
import { deliverChatModel } from '../chat_model_delivery.js';
import { authenticateUser } from '../../diagnosis-auth/authenticate.js';

function persistAgentMessage(sessionId, content, label) {
  query(
    `INSERT INTO diagnosis_messages (session_id, sender, content) VALUES (?, ?, ?)`,
    [sessionId, 'agent', content]
  ).catch(error => {
    console.error(`[${label}]`, formatErrorForLog(error));
  });
}

function formatConversationContext(messages = []) {
  return messages.map(msg => {
    return `${msg.sender === 'user' ? '用户' : '转型顾问 Agent'}: ${msg.content}`;
  }).join('\n\n');
}

function hasRecentAgentContext(messages = []) {
  const previousAgent = [...messages].reverse().find(msg => msg.sender === 'agent');
  return Boolean(previousAgent?.content?.trim());
}

function isContextualShortAnswer(text) {
  const t = text.trim();
  return /^(都有|都要|全部|全都|都可以|第?[一二三四五六七八九十\d]+个?|选?[A-Fa-f1-6]+|有|没有|是|不是|可以|不可以|对|不对|没错|暂时没有)$/i.test(t);
}

function extractTextFromSseData(data) {
  const payload = data.trim();
  if (!payload || payload === '[DONE]') return '';
  try {
    return extractStreamTextFromJson(JSON.parse(payload));
  } catch {
    return '';
  }
}

async function pipeModelStreamToResponse(modelStream, emit) {
  let pending = '';
  let accumulated = '';

  const consumeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let text = '';
    if (trimmed.startsWith('data:')) {
      text = extractTextFromSseData(trimmed.slice(5));
    } else if (trimmed.startsWith('{')) {
      text = extractTextFromSseData(trimmed);
    }

    if (!text) return;
    accumulated += text;
    emit(text);
  };

  for await (const chunk of modelStream) {
    pending += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() || '';
    for (const line of lines) {
      consumeLine(line);
    }
  }

  if (pending.trim()) {
    consumeLine(pending);
  }

  return accumulated;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: '方法不允许' });
  }

  const { sessionId, message, email, password } = req.body || {};

  if (!sessionId || !message || message.trim() === '') {
    return res.status(400).json({ error: '缺少会话 ID 或消息内容' });
  }
  if (!email || !password) {
    return res.status(401).json({ error: '请先登录后继续诊断' });
  }

  // 立即开始流式响应，保证毫秒级 TTFB 反馈
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Transfer-Encoding': 'chunked',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
  });

  let hardTimeoutTimer = null;
  let emittedReply = "";
  const safeEndWithFallback = async (text) => {
    if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
    if (!res.writableEnded && !res.destroyed) {
      await handleFallback(res, sessionId, text || emittedReply);
    }
  };

  hardTimeoutTimer = setTimeout(() => {
    safeEndWithFallback(emittedReply)
      .catch(error => console.error('[Chat Hard Timeout Fallback Error]:', formatErrorForLog(error)));
  }, 90000);

  try {
    // 1. 获取当前会话状态，判断是否存在
    const auth = await authenticateUser(email, password);
    if (!auth.ok) {
      res.write("登录状态无效，请重新登录。");
      return res.end();
    }

    await ensureDiagnosisRuntimeSchema();

    const sessions = await query(`SELECT * FROM diagnosis_sessions WHERE id = ? AND email = ? AND COALESCE(is_hidden, FALSE) = FALSE`, [sessionId, auth.email]);
    if (sessions.length === 0) {
      res.write("抱歉，未能找到该诊断会话。请刷新重试。");
      return res.end();
    }
    const currentSession = sessions[0];
    const isSoftware = currentSession.diagnosis_type === 'software';
    const goalDefinition = getDiagnosisGoalDefinition(currentSession.diagnosis_goal);
    const goalPrompt = formatDiagnosisGoalPrompt(currentSession.diagnosis_goal);

    // 2. 将用户消息写入消息表
    await query(
      `INSERT INTO diagnosis_messages (session_id, sender, content) VALUES (?, ?, ?)`,
      [sessionId, 'user', message]
    );

    // 3. 读取最近的对话消息，上下文同时供画像提取和 AI 对话使用
    const historyRows = await query(
      `SELECT sender, content FROM diagnosis_messages WHERE session_id = ? ORDER BY id DESC LIMIT 15`,
      [sessionId]
    );
    const historyMessages = historyRows.reverse();

    // 3. 过滤纯提问、短语或闲聊，避免不必要的画像提取
    const shouldExtract = (text, messages) => {
      if (!text) return false;
      const t = text.trim();
      if (/^(你好|您好|在吗|在么|谢谢|感谢|hello|hi|👋)$/i.test(t)) return false;
      if (t.length < 5) {
        return isContextualShortAnswer(t) && hasRecentAgentContext(messages);
      }
      if (
        t.includes('？') || 
        t.includes('?') || 
        /^(还需要|还要|需要哪些|哪些信息|是什么|怎么做|如何|为什么|啥|什么)/.test(t) ||
        /(什么信息|哪些信息|还要提供什么|还需要提供什么)/.test(t)
      ) return false;
      return true;
    };

    let extractionPromise = null;
    if (isSoftware ? !/^(你好|您好|谢谢|感谢|hello|hi|👋)$/i.test(message.trim()) : shouldExtract(message, historyMessages)) {
      // 同步发起本地快速粗提取，秒级回馈完整度跳变！
      if (!isSoftware) await extractDiagnosisProfileLocally(sessionId, message);
      // 立刻触发模型提取，与聊天回复并行；响应结束前会等待它落库，避免 Serverless 截断后台任务。
      extractionPromise = (isSoftware ? extractProjectFacts(sessionId, message, historyMessages) : extractDiagnosisProfile(sessionId, message, historyMessages, currentSession.diagnosis_goal))
        .catch((error) => {
          console.error('[Diagnosis Extraction Task Error]:', formatErrorForLog(error));
        });
    }

    // 5. 读取当前已保存的画像事实作为上下文
    const profiles = await query(`SELECT known_facts FROM diagnosis_profiles WHERE session_id = ?`, [sessionId]);
    let currentFacts = {};
    if (profiles.length > 0) {
      try {
        currentFacts = typeof profiles[0].known_facts === 'string' ? JSON.parse(profiles[0].known_facts) : profiles[0].known_facts || {};
      } catch (e) {
        currentFacts = profiles[0].known_facts || {};
      }
    }

    // 构造快速对话的 Prompt
    const conversationContext = formatConversationContext(historyMessages);

    const promptUserContent = `
当前已整理的企业画像事实 (knownFacts):
${JSON.stringify(currentFacts, null, 2)}

本次诊断入口：
${goalPrompt}

当前的对话历史记录:
${conversationContext}

请基于最新的对话历史判断当前访谈阶段，先自然承接用户刚刚提供的信息，再提出一个低负担追问。
追问要优先补齐以下企业画像维度中仍然缺失或含糊的信息：
1. businessContext 企业背景：行业、规模、客户类型、团队结构。
2. targetOutcome 目标结果：增长、降本、提效、风控、体验。
3. priorityScenario 优先场景：最想先解决的 AI/Agent/自动化场景。
4. workflowPain 流程痛点：当前做法、卡点、重复劳动、影响。
5. dataReadiness 数据准备度：表格、文档、客户记录、知识库、数据质量。
6. systemReadiness 系统对接条件：CRM/ERP/飞书/企微/网站/API/权限。
7. decisionReadiness 决策与资源：拍板人、使用人、预算、试点范围、时间窗口。
8. riskAndMetrics 风险与验收：隐私、合规、人工复核、成功指标。
`;

    const systemPrompt = `你是一位面向企业老板和业务负责人的企业 AI 转型诊断顾问。你的目标不是让用户填问卷，而是先理解企业，再围绕用户选择的入口方向，用多轮轻量对话形成具体目标、优先场景和可实施路径，最终沉淀为 30/60/90 天诊断报告。

【本次诊断方向】
${goalPrompt}

【访谈阶段，必须按顺序自然推进】
A. 企业基本情况：先了解主营业务或产品、主要客户、企业/团队规模，以及用户本人或核心团队负责什么。信息不足时只追问缺少的一个部分，不要提前跳到 AI 工具或解决方案。
B. 方向内目标：企业背景基本清楚后，围绕【${goalDefinition?.label || '待确认方向'}】把目标收敛为一个具体经营结果。入口方向只是锚点，不等于目标已经明确；需要继续问清希望改变什么、影响多大或如何衡量。
C. 优先场景与当前流程：再找最值得先做的业务环节，问清谁在做、怎么做、卡在哪里以及造成什么影响。
D. 落地条件：依次补齐数据、系统、决策资源、风险与验收，最后形成首期试点。

用户若明确改变方向，以最新表达为准，但需要简短确认新方向，不要机械坚持入口选择。

【回复原则】：
1. 在企业基本情况阶段，先用一句话复述理解，不要过早下解决方案结论；进入场景阶段后，再给简短商业判断。
2. 不要连续抛出一串问题。每轮最多问 1 个主问题，必要时给 2~4 个选项让用户容易回答。
3. 追问顺序按“企业基本情况 -> 方向内目标 -> 优先场景 -> 流程痛点 -> 数据准备 -> 系统对接 -> 决策资源 -> 风险与验收”。如果用户已经给出某项，不要重复问。
4. 只有当当前主题已经包含“具体业务场景 + 当前做法/流程 + 明确痛点/影响/目标”时，才进入下一个画像维度；如果缺任意一项，继续围绕当前主题追问一轮。
5. 如果用户只说了现象，追问发生在哪个环节；如果说了环节但没说影响，追问造成什么损失或目标；如果说了影响但没说数据/系统，再进入数据准备或系统对接。
6. 每个追问必须能直接补齐一个画像字段，不要问泛泛的“还有吗”“请补充更多信息”。
7. 目标和收益语言必须结合入口方向：增长转化看获客/响应/成交/复购，降本增效看工时/时长/吞吐/差错，AI 试点看 30 天 MVP 和可验证指标，综合转型要先比较机会再确定主线。
8. 不要假装已经知道用户没有提供的信息。可以提出假设，但要明确说“我先假设一下”，并邀请用户纠正。
9. 如果用户否认先前方向或表示困惑，先承认理解偏差，再重新定位真正目标。
10. 请直接输出中文对话文本，严禁返回 JSON，也不要用 markdown 代码块。`;

    const activePrompts = isSoftware ? projectChatPrompts(currentFacts, historyMessages) : {systemPrompt,userPrompt:promptUserContent};
    let accumulatedReply = '';
    try {
      const prompts = { ...activePrompts, temperature: 0.6 };
      const result = await deliverChatModel({
        mode: process.env.DIAGNOSIS_CHAT_DELIVERY_MODE || 'auto',
        stream: (timeout, signal) => streamText({ ...prompts, timeout, signal }),
        generate: (timeout, signal) => generateText({ ...prompts, timeout, signal }),
        consume: pipeModelStreamToResponse,
        emit: text => { if (!res.writableEnded && !res.destroyed) { res.write(text); emittedReply += text; } },
        isClosed: () => res.writableEnded || res.destroyed,
        onFallback: reason => console.warn('[Diagnosis Chat Fallback]', reason)
      });
      accumulatedReply = result.text;
      console.log('[Diagnosis Chat Delivery]', result.mode, 'characters=' + accumulatedReply.length);
      if (result.incomplete) {
        await safeEndWithFallback(accumulatedReply);
        if (extractionPromise) await extractionPromise;
        return;
      }
      if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
      if (res.writableEnded || res.destroyed) return;
      if (accumulatedReply?.trim()) {
        res.end();
        persistAgentMessage(sessionId, accumulatedReply, 'Chat Save Error');
        if (extractionPromise) {
          await extractionPromise;
        }
        return;
      }
      await safeEndWithFallback('');
      if (extractionPromise) {
        await extractionPromise;
      }
      return;
    } catch (apiErr) {
      console.error('[Chat Stream API Error]:', formatErrorForLog(apiErr));
      await safeEndWithFallback(accumulatedReply);
      if (extractionPromise) {
        await extractionPromise;
      }
      return;
    }

  } catch (error) {
    console.error('Diagnosis chat API error:', formatErrorForLog(error));
    try {
      await safeEndWithFallback('');
    } catch (fallbackErr) {
      console.error('Failed to execute fallback:', formatErrorForLog(fallbackErr));
      if (!res.writableEnded) {
        res.end();
      }
    }
  } finally {
    if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
  }
}

// 统一超时与异常兜底回复函数
async function handleFallback(res, sessionId, currentAccumulated) {
  const fallbackReply = "模型这次没有在可接受时间内完成返回。已记录当前场景，后台画像会继续整理；您可以稍后重试，或继续补充更多业务细节。";
  
  const responseText = currentAccumulated.includes(fallbackReply)
    ? currentAccumulated
    : `${currentAccumulated}\n\n[提示] ${fallbackReply}`;

  const remaining = responseText.slice(currentAccumulated.length);
  if (remaining) {
    res.write(remaining);
  }

  res.end();
  persistAgentMessage(sessionId, responseText, 'Chat Persist Fallback Error');
}

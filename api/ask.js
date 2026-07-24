const { gzip } = require('zlib');
const { promisify } = require('util');
const { readFile } = require('fs/promises');
const path = require('path');
const gzipAsync = promisify(gzip);

// ─── Rate limiting ────────────────────────────────────────
const rateLimitMap = new Map(); // ip -> { count, resetAt }

function getRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  
  if (!entry || now > entry.resetAt) {
    // Reset
    const resetAt = now + 2 * 60 * 60 * 1000; // 2 hours
    rateLimitMap.set(ip, { count: 0, resetAt });
    return { remaining: 10, resetAt };
  }
  
  return { remaining: Math.max(0, 10 - entry.count), resetAt: entry.resetAt };
}

function consumeRateLimit(ip) {
  const now = Date.now();
  let entry = rateLimitMap.get(ip);
  
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 2 * 60 * 60 * 1000 };
    rateLimitMap.set(ip, entry);
  }
  
  entry.count++;
  return { remaining: Math.max(0, 10 - entry.count), resetAt: entry.resetAt };
}

// Clean old entries every hour
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, 60 * 60 * 1000);

// ─── Load chat data ───────────────────────────────────────
let chatData = null;

async function loadChat() {
  if (chatData) return chatData;
  
  const dataDir = path.join(__dirname, '..', 'data');
  
  // Try gzipped first
  try {
    const gzPath = path.join(dataDir, 'chat.json.gz');
    const buf = await readFile(gzPath);
    const { ungzip } = require('zlib');
    const unzip = promisify(require('zlib').ungzip);
    const decompressed = await unzip(buf);
    chatData = JSON.parse(decompressed.toString());
    console.log(`Chat loaded: ${chatData.total} messages, ${chatData.days.length} days`);
    return chatData;
  } catch (e) {
    // Fallback to uncompressed
    const jsonPath = path.join(dataDir, 'chat.json');
    const raw = await readFile(jsonPath, 'utf-8');
    chatData = JSON.parse(raw);
    console.log(`Chat loaded (uncompressed): ${chatData.total} messages`);
    return chatData;
  }
}

// ─── Date extraction from question ────────────────────────
const MONTHS_PT = {
  'janeiro': '01', 'fevereiro': '02', 'março': '03', 'abril': '04',
  'maio': '05', 'junho': '06', 'julho': '07', 'agosto': '08',
  'setembro': '09', 'outubro': '10', 'novembro': '11', 'dezembro': '12'
};

const MONTHS_PT_SHORT = {
  'jan': '01', 'fev': '02', 'mar': '03', 'abr': '04',
  'mai': '05', 'jun': '06', 'jul': '07', 'ago': '08',
  'set': '09', 'out': '10', 'nov': '11', 'dez': '12'
};

function extractDates(question) {
  const q = question.toLowerCase();
  const dates = [];
  
  // Pattern: "dia 28 de julho de 2025" or "28 de julho"
  const ptDateRegex = /(\d{1,2})\s+de\s+(\w+)(?:\s+de\s+(\d{4}))?/g;
  let match;
  while ((match = ptDateRegex.exec(q)) !== null) {
    const day = match[1].padStart(2, '0');
    const monthStr = match[2].toLowerCase();
    const year = match[3] || '2025';
    const month = MONTHS_PT[monthStr] || MONTHS_PT_SHORT[monthStr];
    if (month) {
      dates.push(`${year}-${month}-${day}`);
    }
  }
  
  // Pattern: DD/MM/YYYY
  const brDateRegex = /(\d{2})\/(\d{2})\/(\d{4})/g;
  while ((match = brDateRegex.exec(q)) !== null) {
    dates.push(`${match[3]}-${match[2]}-${match[1]}`);
  }
  
  // Pattern: "YYYY-MM-DD"
  const isoDateRegex = /(\d{4})-(\d{2})-(\d{2})/g;
  while ((match = isoDateRegex.exec(q)) !== null) {
    dates.push(match[0]);
  }
  
  return [...new Set(dates)];
}

function findRelevantDays(question, days) {
  const q = question.toLowerCase();
  const dateKeys = extractDates(question);
  
  // If specific dates found, return those days
  if (dateKeys.length > 0) {
    return days.filter(d => dateKeys.includes(d.d));
  }
  
  // Check for relative terms
  const now = new Date();
  
  if (q.includes('ontem')) {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const key = yesterday.toISOString().split('T')[0];
    return days.filter(d => d.d === key);
  }
  
  if (q.includes('essa semana') || q.includes('esta semana')) {
    const weekAgo = new Date(now);
    weekAgo.setDate(weekAgo.getDate() - 7);
    const cutoff = weekAgo.toISOString().split('T')[0];
    return days.filter(d => d.d >= cutoff);
  }
  
  if (q.includes('esse mês') || q.includes('este mês')) {
    const monthAgo = new Date(now);
    monthAgo.setMonth(monthAgo.getMonth() - 1);
    const cutoff = monthAgo.toISOString().split('T')[0];
    return days.filter(d => d.d >= cutoff);
  }
  
  if (q.includes('últimos') || q.includes('ultimos') || q.includes('recentes')) {
    const recent = new Date(now);
    recent.setDate(recent.getDate() - 30);
    const cutoff = recent.toISOString().split('T')[0];
    return days.filter(d => d.d >= cutoff);
  }
  
  // No date found, return last 3 days by default
  const lastDays = days.slice(-3);
  return lastDays;
}

// ─── DeepSeek API call ────────────────────────────────────
const DEEPSEEK_API = 'https://api.deepseek.com/v1/chat/completions';

async function askDeepSeek(question, contextDays) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error('DEEPSEEK_API_KEY não configurada');
  }
  
  // Build context from relevant days
  let context = '';
  for (const day of contextDays.slice(0, 3)) { // Max 3 days
    const dateStr = new Date(day.d + 'T12:00:00').toLocaleDateString('pt-BR', {
      day: 'numeric', month: 'long', year: 'numeric'
    });
    context += `\n=== ${dateStr} (${day.n} mensagens) ===\n`;
    context += `Principais falantes: ${day.p.join(', ')}\n\n`;
    
    // Add messages (limit to avoid token overflow)
    const msgs = day.msgs.slice(-50);
    for (const m of msgs) {
      context += `[${m.t}] ${m.s}: ${m.m}\n`;
    }
  }
  
  const systemPrompt = `Você é um assistente que analisa conversas de WhatsApp do grupo "Cabaré", um grupo de amigos brasileiros. 
Responda em português brasileiro, com o mesmo estilo descontraído e brincalhão do grupo.
Use as mensagens fornecidas como contexto para responder.
Seja engraçado e zoeiro quando apropriado, mas mantenha os fatos corretos.
Se não souber algo, admita de forma engraçada.`;

  const userPrompt = `Contexto das conversas do grupo:\n${context}\n\nPergunta: ${question}`;
  
  const response = await fetch(DEEPSEEK_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'deepseek-v4-flash',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      max_tokens: 1000,
      temperature: 0.8,
    })
  });
  
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`DeepSeek API error ${response.status}: ${errText}`);
  }
  
  const data = await response.json();
  return data.choices[0].message.content;
}

// ─── Vercel serverless handler ────────────────────────────
module.exports = async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }
  
  const { question } = req.body;
  if (!question || typeof question !== 'string' || question.trim().length === 0) {
    return res.status(400).json({ error: 'Envie uma pergunta válida' });
  }
  
  if (question.length > 500) {
    return res.status(400).json({ error: 'Pergunta muito longa (máx 500 caracteres)' });
  }
  
  // Rate limit
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 
             req.socket?.remoteAddress || 'unknown';
  const { remaining } = getRateLimit(ip);
  
  if (remaining <= 0) {
    return res.status(429).json({ 
      error: 'Limite de 10 perguntas atingido. Aguarde 2 horas para fazer novas perguntas.',
      remaining: 0
    });
  }
  
  try {
    const chat = await loadChat();
    const relevantDays = findRelevantDays(question, chat.days);
    
    if (relevantDays.length === 0) {
      consumeRateLimit(ip);
      return res.json({ 
        answer: 'Não encontrei nenhuma conversa relevante pra sua pergunta. Tenta ser mais específico: "o que aconteceu no dia 28 de julho de 2025?"',
        remaining: getRateLimit(ip).remaining - 1
      });
    }
    
    // Check for media-only days (no text)
    const hasText = relevantDays.some(d => d.msgs.some(m => !m.m.includes('[📷 Mídia]')));
    if (!hasText) {
      consumeRateLimit(ip);
      const dates = relevantDays.map(d => new Date(d.d + 'T12:00:00').toLocaleDateString('pt-BR')).join(', ');
      return res.json({
        answer: `Nesse(s) dia(s) (${dates}) o povo só mandou mídia, não deu pra extrair muita conversa não 😅`,
        remaining: getRateLimit(ip).remaining - 1
      });
    }
    
    const answer = await askDeepSeek(question, relevantDays);
    const rateInfo = consumeRateLimit(ip);
    
    return res.json({
      answer,
      remaining: rateInfo.remaining,
      resetAt: rateInfo.resetAt,
      dates_analyzed: relevantDays.map(d => d.d)
    });
    
  } catch (error) {
    console.error('Error:', error);
    const rateInfo = consumeRateLimit(ip);
    return res.status(500).json({ 
      error: 'Erro ao processar sua pergunta. Tenta de novo!',
      remaining: rateInfo.remaining
    });
  }
};

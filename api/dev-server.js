// Local dev server that mimics Vercel serverless
const express = require('express');
const path = require('path');

const app = express();
const PORT = 3456;

// Parse JSON body
app.use(express.json({ limit: '1mb' }));

// Serve static files from root
app.use(express.static(path.join(__dirname, '..')));

// API endpoint - uses the same handler as Vercel
const askHandler = require('./ask');

app.post('/api/ask', async (req, res) => {
  // Make it look like a Vercel request
  req.headers['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.ip || '127.0.0.1';
  await askHandler(req, res);
});

app.listen(PORT, () => {
  console.log(`\n  🍻 Cabaré Analytics rodando em:`);
  console.log(`  📍 http://localhost:${PORT}`);
  console.log(`  🤖 API:  http://localhost:${PORT}/api/ask`);
  console.log(`\n  Precisa da chave DEEPSEEK_API_KEY pra IA funcionar!`);
  console.log(`  Exporte: export DEEPSEEK_API_KEY="sk-..."\n`);
});

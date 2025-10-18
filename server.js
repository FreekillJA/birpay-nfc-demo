
const express = require('express');
const cors = require('cors');
const path = require('path');
const app = express();
app.use(cors());
app.use(express.json());
const PORT = process.env.PORT || 5173;

app.use(express.static(path.join(__dirname,'public')));

// In-memory store
const store = { payments: [], fees: {
  birbank_card: { rate: 0.012, fixed: 0 },
  birbank_miles: { rate: 0.014, fixed: 0 },
  abb_card: { rate: 0.017, fixed: 0 },
  m10: { rate: 0.010, fixed: 0 },
  birbonus: { rate: 0.009, fixed: 0 },
  bnpl: { rate: 0.020, fixed: 0 },
  card: { rate: 0.022, fixed: 0 },
  default: { rate: 0.018, fixed: 0 }
}};

// SSE
let clients = [];
app.get('/events', (req,res) => {
  res.writeHead(200, {
    'Content-Type':'text/event-stream',
    'Cache-Control':'no-cache',
    'Connection':'keep-alive',
    'Access-Control-Allow-Origin':'*'
  });
  res.write('\n');
  const client = { id: Date.now(), res };
  clients.push(client);
  req.on('close', () => { clients = clients.filter(c => c.id !== client.id); });
});
function push(evt, payload) {
  clients.forEach(c => {
    c.res.write(`event: ${evt}\n`);
    c.res.write(`data: ${JSON.stringify({ ts: Date.now(), payload })}\n\n`);
  });
}

// Helpers
function cancelOldPendings(merchantId, counterId) {
  store.payments.forEach(p => {
    if (p.merchantId===merchantId && p.counterId===counterId && p.status==='PENDING' && !p.locked) {
      p.status = 'CANCELLED';
      p.cancelReason = 'REPLACED';
    }
  });
}
function computeFee(method, amount) {
  const f = store.fees[method] || store.fees.default;
  const fee = +(amount * f.rate + f.fixed).toFixed(2);
  return { feeAmount: fee, netAmount: +(amount - fee).toFixed(2) };
}

// TTL cleanup interval
setInterval(() => {
  const now = Date.now();
  store.payments.forEach(p => {
    if (p.status==='PENDING' && now > p.expiresAt) {
      p.status = 'CANCELLED';
      p.cancelReason = 'EXPIRED';
      push('payment_updated', p);
    }
  });
}, 1000*20);

// API
app.get('/api/pending/active', (req,res) => {
  const { merchantId, counterId } = req.query;
  const now = Date.now();
  const p = store.payments.find(x => x.merchantId===merchantId && x.counterId===counterId && x.status==='PENDING' && now < x.expiresAt);
  if (!p) return res.json({ ok:false });
  const ttlRemaining = Math.max(0, p.expiresAt - now);
  return res.json({ ok:true, payment: { ...p, ttlRemaining } });
});

app.post('/api/pending/create', (req,res) => {
  const { merchantId, counterId, amount, method='default' } = req.body || {};
  if (!merchantId || !counterId || !(amount>0)) return res.status(400).json({ ok:false, error:'bad_request' });
  // if there is locked pending -> refuse replacement
  const locked = store.payments.find(x => x.merchantId===merchantId && x.counterId===counterId && x.status==='PENDING' && x.locked);
  if (locked) return res.json({ ok:false, error: 'locked_in_progress' });
  cancelOldPendings(merchantId, counterId);
  const op = 'op_' + Math.random().toString(36).slice(2,10);
  const now = Date.now();
  const p = {
    operationId: op,
    merchantId, counterId,
    amount: +(+amount).toFixed(2), currency: 'AZN',
    status:'PENDING', method: method==='default'?null:method,
    createdAt: now, expiresAt: now + 10*60*1000, locked:false
  };
  store.payments.push(p);
  push('payment_created', p);
  return res.json({ ok:true, operationId: op, payment: p });
});

app.post('/api/pending/cancel', (req,res) => {
  const { operationId } = req.body || {};
  const p = store.payments.find(x => x.operationId===operationId);
  if (!p) return res.json({ ok:false, error:'not_found' });
  if (p.status!=='PENDING') return res.json({ ok:false, error:'not_pending' });
  p.status = 'CANCELLED'; p.cancelReason='MANUAL';
  push('payment_updated', p);
  return res.json({ ok:true });
});

app.post('/api/pay/start', (req,res) => {
  const { operationId } = req.body || {};
  const p = store.payments.find(x => x.operationId===operationId);
  if (!p) return res.json({ ok:false, error:'not_found' });
  if (p.status!=='PENDING') return res.json({ ok:false, error:'not_pending' });
  p.locked = true;
  push('payment_updated', p);
  return res.json({ ok:true });
});

app.post('/webhook', (req,res) => {
  const { operationId, status, method } = req.body || {};
  const p = store.payments.find(x => x.operationId===operationId);
  if (!p) return res.json({ ok:false, error:'not_found' });
  if (status==='PAID') {
    p.status = 'PAID';
    p.method = p.method || method || 'card';
    const fee = computeFee(p.method, p.amount);
    p.feeAmount = fee.feeAmount; p.netAmount = fee.netAmount;
    p.rrn = String(Math.floor(1e11 + Math.random()*9e11));
  } else if (status==='FAILED') {
    p.status = 'FAILED';
  }
  push('payment_updated', p);
  return res.json({ ok:true });
});

app.get('/api/payments', (req,res) => {
  return res.json({ ok:true, items: store.payments.sort((a,b)=>b.createdAt-a.createdAt) });
});

app.get('/api/config/fees', (req,res)=> res.json({ ok:true, fees: store.fees }));

app.post('/api/refund', (req,res) => {
  const { operationId } = req.body || {};
  const p = store.payments.find(x => x.operationId===operationId);
  if (!p) return res.json({ ok:false, error:'not_found' });
  if (p.status!=='PAID') return res.json({ ok:false, error:'not_paid' });
  p.status = 'REFUNDED'; push('payment_updated', p); return res.json({ ok:true });
});

// Routing to checkout
app.get('/t/:merchantId/:counterId', (req,res)=> {
  res.sendFile(path.join(__dirname,'public','checkout.html'));
});

app.listen(PORT, () => console.log('Listening on '+PORT));

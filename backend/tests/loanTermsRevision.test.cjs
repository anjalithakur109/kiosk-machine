const {test}=require('node:test');const assert=require('node:assert/strict');
const {registerLoanRoutes}=require('../routes/loanRoutes');
for (const route of ['borrower-signature','mark-disbursed','send-voucher']) {
 test(route+' rejects a stale terms revision before any mutation',async()=>{
  const routes=new Map();let mutations=0;
  const app={all(){},get(){},post(path,handler){routes.set(path,handler)}};
  registerLoanRoutes(app,{db:{query:async()=>[{id:7}],execute:async()=>{mutations++;throw Error('must not mutate')}},normalizeMobileForComparison:v=>v});
  const res={statusCode:200,status(code){this.statusCode=code;return this},json(value){this.body=value;return this}};
  await routes.get('/api/loan-journey/'+route)({body:{loanId:'TEST',termsRevision:6,signatureDataUrl:'data:image/png;base64,test',amount:1000,denominationDetails:[{amount:1000}]}},res);
  assert.equal(res.statusCode,409);assert.equal(res.body.code,'TERMS_REVISED');assert.equal(mutations,0);
 });
}

const {test}=require('node:test');const assert=require('node:assert/strict');
const {panAadhaarMatches,checkAadhaarIdentity}=require('../services/aadhaarIdentityGuard');

test('PAN-linked Aadhaar comparison uses only the last 2 real digits',()=>{
 assert.equal(panAadhaarMatches('XXXXXXXX6897','6897'),true);
 assert.equal(panAadhaarMatches('XXXXXXXX6897','1297'),true);
 assert.equal(panAadhaarMatches('XXXXXXXX6897','3871'),false);
 assert.equal(panAadhaarMatches('86XXXXXXXX59','9959'),true);
 assert.equal(panAadhaarMatches('86XXXXXXXX59','8659'),true);
 assert.equal(panAadhaarMatches('84XXXXXXXX13','3871'),false);
 assert.equal(panAadhaarMatches(null,'3871'),true);
 assert.equal(panAadhaarMatches('XXXXXXXXXXXX','3871'),true);
});

const fakeDb=({pan=[],aadhaar=[],otherPan=[],loans=[]})=>({query:async(sql,params)=>{
 if(/FROM loan_journeys/.test(sql))return loans.includes(params[0])?[{1:1}]:[];
 if(/FROM pan_details/.test(sql))return /user_id/.test(sql)?pan:otherPan;
 return aadhaar;
}});

test('blocks e-Aadhaar not linked to the PAN',async()=>{
 const r=await checkAadhaarIdentity(fakeDb({pan:[{pan:'AXLPC1446Q',aadhaar_number:'XXXXXXXX6897'}]}),{mobile:'7011839877',aadhaarLast4:'3871',aadhaarName:'SHUBHAM CHHABRA',aadhaarDob:'13/09/1994'});
 assert.equal(r.code,'AADHAAR_PAN_MISMATCH');
});

test('blocks the same Aadhaar already verified on another mobile',async()=>{
 const db=fakeDb({pan:[{pan:'X',aadhaar_number:'84XXXXXXXX71'}],aadhaar:[{mobile_number:'7011839877',name:'SHUBHAM CHHABRA'},{mobile_number:'7838356895',name:'SHUBHAM CHHABRA'}],loans:['7011839877']});
 const r=await checkAadhaarIdentity(db,{mobile:'7838356895',aadhaarLast4:'3871',aadhaarName:'SHUBHAM CHHABRA',aadhaarDob:'13/09/1994'});
 assert.equal(r.code,'AADHAAR_ALREADY_USED');
});

test('allows a matching PAN and an Aadhaar seen only on the same mobile or a different person',async()=>{
 const db=fakeDb({pan:[{pan:'X',aadhaar_number:'XXXXXXXX3871'}],aadhaar:[{mobile_number:'917011839877',name:'SHUBHAM CHHABRA'},{mobile_number:'9999999999',name:'RAHUL VERMA'}]});
 const r=await checkAadhaarIdentity(db,{mobile:'7011839877',aadhaarLast4:'3871',aadhaarName:'SHUBHAM CHHABRA',aadhaarDob:'13/09/1994'});
 assert.equal(r.ok,true);
});

test('ignores an abandoned e-Aadhaar attempt on another mobile with no PAN or loan',async()=>{
 const db=fakeDb({pan:[{pan:'DCQPM5931M',aadhaar_number:'XXXXXXXX0205'}],aadhaar:[{mobile_number:'7799860705',name:'MEDIDI GANESH'}]});
 const r=await checkAadhaarIdentity(db,{mobile:'7569131022',aadhaarLast4:'0205',aadhaarName:'MEDIDI GANESH',aadhaarDob:'20/05/1997'});
 assert.equal(r.ok,true);
});

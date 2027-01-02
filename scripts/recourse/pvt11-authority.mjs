import assert from 'node:assert/strict';
import { Interface, keccak256, sha256, toUtf8Bytes } from 'ethers';
import { HASH_ACCOUNT_ABI as accountApi } from '../../provian-agent-sdk/dist/hash-account.js';
import { prepareDurableHashAuthority } from './hash-authority-durable.mjs';
import { verifyHashAuthorityPlan } from './hash-authority-plan.mjs';
import { accountRuntimeHash } from './pvt11-authority-pin.mjs';
import { V1 } from './pvt10-retirement.mjs';
import { commonHead, openDelivery } from './pvt11-delivery.mjs';

const executed=new Interface(['event Executed(uint256 indexed nonce,address indexed target,bool success)']);
const actions=new Map([['retire:publish','retirement'],['pointer:registerLegacyRetirements','legacy'],['pointer:publish','publication']]);
const digest=x=>sha256(toUtf8Bytes(JSON.stringify(x)));

export function verifyExecution(receipt,plan){
  const events=receipt.logs.filter(l=>l.address.toLowerCase()===plan.account && !l.removed)
    .map(l=>executed.parseLog(l)).filter(e=>e?.name==='Executed');
  assert.equal(events.length,1);
  const [nonce,target,success]=events[0].args;
  assert.equal(nonce,BigInt(plan.nonce));
  assert.equal(target.toLowerCase(),plan.target);
  assert.equal(success,true,'pointer call failed');
}

// The only authority requests are the runner's three exact pointer calls.
// Freeze the unsigned intent before opening the vault, then authenticate the
// durable winner on every retry. Signing and sponsorship are separate actions.
export async function executePointer({account,tx,pin,port,db,store,vault,state,approveHash,approve,loadSigner,
  fees,gasPayer,validate,log}){
  const name=actions.get(tx.label);
  assert(name && tx.value==='0');
  const target=name==='retirement'?V1.pointer:pin.address;
  const targetRuntimeHash=name==='retirement'?V1.runtimeHash:pin.runtimeHash;
  assert.equal(tx.to.toLowerCase(),target);
  const read=async(method,h)=>accountApi.decodeFunctionResult(method,
    await port.call(account,accountApi.encodeFunctionData(method),h))[0];
  const key=name+'-intent';
  const saved=state.read(key);
  const h=(await port.finalizedBlock()).hash;
  const plan={schema:'provian.hash-authority-plan.v1',account,target,
    currentRoot:saved?.currentRoot??await read('keyCommitment',h),targetRuntimeHash,
    nonce:saved?.nonce??String(await read('nonce',h)),value:'0',callGas:'4000000',data:tx.data};
  if(saved)assert.deepEqual(plan,saved);
  const slot=digest({chainId:'8453',account,nonce:plan.nonce});
  if(!(await store.read(slot))){
    await verifyHashAuthorityPlan(plan,port,accountRuntimeHash);
    await validate('before-approval');
    assert.equal(await approveHash({name,plan:structuredClone(plan),digest:digest(plan)}),digest(plan));
    await validate('before-signing');
    state.create(key,plan);
  }else assert(saved,'unrecognized authority operation');
  const record=await prepareDurableHashAuthority({plan,accountRuntimeHash,port,vault,store});
  const call={label:name,from:gasPayer,to:account,value:'0',data:record.transaction.data};
  const fresh=async boundary=>{
    if(boundary==='opening')return;
    const {hash}=await commonHead(port);
    assert.equal(await read('nonce',hash),BigInt(plan.nonce));
    assert.equal(await read('keyCommitment',hash),plan.currentRoot);
    assert.equal(keccak256(await port.code(target,hash)),targetRuntimeHash);
    assert.equal(keccak256(await port.code(account,hash)),accountRuntimeHash);
    await validate(boundary);
    if(boundary==='simulation'||boundary==='broadcast'){
      const result=await port.call(account,call.data,hash);
      assert.equal(accountApi.decodeFunctionResult('execute',result)[0],true,'pointer simulation failed');
    }
  };
  const d=await openDelivery({port,db,steps:[call],planDigest:digest(plan),fees,approve,loadSigner,validate:fresh,log});
  try{
    const receipt=await d.submit(gasPayer,call);
    verifyExecution(receipt,plan);
    await d.complete();
    assert.equal(await read('nonce',receipt.blockHash),BigInt(plan.nonce)+1n);
    assert.equal(await read('keyCommitment',receipt.blockHash),record.operation.nextCommitment);
    return receipt;
  }finally{await d.release();}
}

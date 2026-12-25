/* SPDX-License-Identifier: GPL-3.0-only. Allowlisted transport diagnostics; never retains URL, credentials,
 * request body, raw response, email or server messages. The SDK owns auth. */
import {vaultTransport} from './desktop-transport.js';
let trace={};
export const resetAuthDiagnostics=()=>{trace={};};
export const getAuthDiagnostic=(stage)=>trace[stage];
function authStage(input){
 try{
  const path=new URL(input instanceof Request?input.url:String(input)).pathname;
  if(/\/identity\/accounts\/prelogin(?:\/password)?$/.test(path))return 'prelogin';
  if(/\/identity\/connect\/token$/.test(path))return 'token';
 }catch{}
 return null;
}
async function boundedJson(response){
 if(!response.body||!/application\/json/i.test(response.headers.get('content-type')??''))return null;
 const stream=response.body.getReader(),decoder=new TextDecoder();let bytes=0,text='';
 try{
  for(;;){
   const {value,done}=await stream.read();if(done)break;
   bytes+=value.byteLength;if(bytes>16_384){void stream.cancel();return null;}
   text+=decoder.decode(value,{stream:true});
  }
  return JSON.parse(text+decoder.decode());
 }catch{return null;}finally{stream.releaseLock();}
}
function category(body,status){
 if(status===429)return 'rate-limit';
 if(status>=500)return 'server';
 if(!body)return null;
 if(Array.isArray(body.TwoFactorProviders)||Array.isArray(body.twoFactorProviders)||body.TwoFactorProviders2||body.twoFactorProviders2)return 'mfa';
 const description=[body.error_description,body.ErrorModel?.Message,body.errorModel?.message,body.message].filter(v=>typeof v==='string').join(' ');
 if(/two factor required/i.test(description))return 'mfa';
 if(/username or password is incorrect|invalid username or password/i.test(description))return 'bad-credentials';
 if(/verify your email|email (?:address )?(?:is )?not verified/i.test(description))return 'verify-email';
 if(/SSO sign-in is required/i.test(description))return 'sso';
 if(/account (?:is )?disabled|user (?:is |has been )?disabled/i.test(description))return 'disabled';
 if(/captcha/i.test(description))return 'captcha';
 if(/device.*notification|login notification email/i.test(description))return 'device-email';
 if(body.error==='invalid_grant')return 'invalid-grant';
 if(body.error==='invalid_client'||body.error==='invalid_request'||body.error==='invalid_scope')return 'protocol';
 return null;
}
export function installVaultFetch(){
 const underlying=globalThis.fetch.bind(globalThis);
 globalThis.fetch=async(input,init)=>{
  const stage=authStage(input);let response;
  try{response=await vaultTransport(input,{...init,credentials:'omit',redirect:'error'},underlying);}
  catch(error){if(stage)trace[stage]={network:true};throw error;}
  if(stage){
   trace[stage]={status:response.status};
   if(!response.ok){
    const body=await boundedJson(response.clone());
    trace[stage].category=category(body,response.status);
   }
  }
  return response;
 };
}
export function authDiagnosticMessage(stage,error){
 const diagnostic=getAuthDiagnostic(stage);
 if(diagnostic?.network)return stage==='token'?'账号认证请求未收到HTTP响应，请检查浏览器 CORS、HTTPS 或代理网络。':'保险库预登录请求未收到HTTP响应，请检查 HTTPS、CORS 和代理网络。';
 const status=diagnostic?.status;const label=status?'（HTTP '+status+'）':'（未获得HTTP状态）';
 switch(diagnostic?.category){
  case 'mfa':return '账号已要求两步验证，当前客户端暂不支持此额外认证'+label+'。';
  case 'bad-credentials':return '账号或主密码验证未通过'+label+'。';
  case 'verify-email':return '账号需要先完成邮箱验证'+label+'。';
  case 'sso':return '账号必须通过 SSO 登录，当前客户端暂不支持'+label+'。';
  case 'disabled':return '账号已被服务端禁用'+label+'。';
  case 'captcha':return '账号认证需要验证码，当前客户端暂不支持'+label+'。';
  case 'device-email':return '账号的新设备验证邮件发送失败，请检查服务 SMTP 设置'+label+'。';
  case 'rate-limit':return '账号请求被服务限流，请稍后重试'+label+'。';
  case 'server':return '保险库服务处理认证时出错，请稍后重试'+label+'。';
  case 'invalid-grant':return '账号认证授权被拒绝，服务端未提供可识别原因'+label+'。';
  case 'protocol':return '账号认证协议请求被服务端拒绝'+label+'。';
 }
 if(error?.variant==='InvalidUsernameOrPassword')return '账号或主密码验证未通过'+label+'。';
 if(error?.variant==='PasswordAuthenticationDataDerivation')return '账号密钥派生失败，请核对 KDF 和账号兼容性'+label+'。';
 if(status===200)return '账号认证服务已响应，但官方 SDK 无法解析认证响应'+label+'。';
 return stage==='token'?'账号认证请求未完成'+label+'，请检查网络、账号授权和额外验证要求。':'保险库预登录请求失败'+label+'，请核对网络及服务。';
}

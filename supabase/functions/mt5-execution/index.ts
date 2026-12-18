import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const encoder=new TextEncoder();
async function digest(value:string):Promise<Uint8Array>{return new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value)));}
async function constantTimeEqual(a:string,b:string):Promise<boolean>{
  const [x,y]=await Promise.all([digest(a),digest(b)]);let diff=0;
  for(let i=0;i<x.length;i++)diff|=x[i]^y[i];return diff===0;
}
function json(status:number,body:Record<string,unknown>){
  return new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
}
async function rpc(name:string,body:Record<string,unknown>){
  const base=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
  const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  if(!base||!key)throw new Error("execution_backend_not_configured");
  const response=await fetch(`${base}/rest/v1/rpc/${name}`,{
    method:"POST",headers:{"Content-Type":"application/json",apikey:key,Authorization:`Bearer ${key}`},
    body:JSON.stringify(body)
  });
  const raw=await response.text();
  if(!response.ok){console.error("execution_rpc_failed",name,response.status,raw.slice(0,500));throw new Error("execution_backend_unavailable");}
  return raw?JSON.parse(raw):null;
}
Deno.serve(async(req:Request)=>{
  if(req.method!=="GET"&&req.method!=="POST")return json(405,{error:"method_not_allowed"});
  const token=Deno.env.get("FXBOT_INGEST_TOKEN")??"",userId=Deno.env.get("FXBOT_USER_ID")??"";
  if(!token||!userId)return json(503,{error:"execution_bridge_not_configured"});
  const auth=req.headers.get("Authorization")??"",supplied=auth.startsWith("Bearer ")?auth.slice(7):"";
  if(!supplied||!(await constantTimeEqual(supplied,token)))return json(401,{error:"unauthorized"});
  try{
    if(req.method==="GET"){
      const url=new URL(req.url),login=url.searchParams.get("account_login")??"";
      if(url.searchParams.get("server")!=="FBS-Demo"||url.searchParams.get("demo")!=="true"||!/^\d{4,20}$/.test(login))
        return json(403,{error:"verified_fbs_demo_identity_required"});
      const command=await rpc("claim_fxbot_demo_order",{p_user_id:userId,p_account_login:login});
      return json(200,{accepted:true,command:command??null});
    }
    const raw=await req.text();if(raw.length>8192)return json(413,{error:"payload_too_large"});
    let p:Record<string,unknown>;try{p=JSON.parse(raw);}catch{return json(400,{error:"invalid_json"});}
    const login=String(p.account_login??"");
    if(p.is_demo!==true||p.server!=="FBS-Demo"||!/^\d{4,20}$/.test(login))
      return json(403,{error:"verified_fbs_demo_identity_required"});
    const result=await rpc("report_fxbot_demo_order",{
      p_user_id:userId,p_account_login:login,p_order_id:p.order_id,p_claim_token:p.claim_token,
      p_status:p.status,p_broker_ticket:p.broker_ticket??null,p_fill_price:p.fill_price??null,
      p_fill_volume:p.fill_volume??null,p_error:p.error??null
    });
    return json(result?.accepted?202:409,result??{accepted:false});
  }catch(error){
    console.error("mt5_execution_failed",String((error as Error)?.message??error));
    return json(503,{error:"execution_backend_unavailable"});
  }
});

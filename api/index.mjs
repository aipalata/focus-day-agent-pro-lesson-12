import {randomUUID} from 'node:crypto';
import {waitUntil} from '@vercel/functions';
import {productionService,validCronToken} from '../src/cloud.mjs';
export const config={maxDuration:300};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  const send=(status,data)=>res.status(status).json(data);
  try{
    const url=new URL(req.url,`https://${req.headers.host}`),route=url.searchParams.get('route')||url.pathname.replace(/^\/api\/?/,'');
    const service=productionService();
    if(route==='cron'){
      if(req.method!=='POST'||!validCronToken(req.headers.authorization,`Bearer ${process.env.FOCUS_CRON_SECRET||''}`)||!process.env.FOCUS_CRON_SECRET)return send(403,{error:'Доступ запрещён.'});
      waitUntil(service.tick().catch(()=>console.error('Focus scheduled check failed')));return send(202,{ok:true});
    }
    if(req.headers['sec-fetch-site']==='cross-site'||req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)return send(403,{error:'Запрос должен исходить из приложения.'});
    const cookies=Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim().split('=')));
    const id=uuid.test(cookies.focus_workspace||'')?cookies.focus_workspace:randomUUID();
    if(id!==cookies.focus_workspace)res.setHeader('Set-Cookie',`focus_workspace=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`);
    let body=req.body||{};if(typeof body==='string')body=JSON.parse(body);
    if(Buffer.byteLength(JSON.stringify(body))>64000)return send(413,{error:'Слишком большой запрос.'});
    if(req.method!=='GET'&&!req.headers['content-type']?.startsWith('application/json'))return send(415,{error:'Ожидается JSON.'});
    const query=new URLSearchParams(url.searchParams);query.delete('route');
    const result=await service.request(id,{path:`/api/${route}?${query}`,method:req.method,body});
    if(route==='run'&&result.status===202)waitUntil(service.process(id,result.data.runId).catch(()=>console.error('Focus background check failed')));
    return send(result.status,result.data);
  }catch(e){return send(e.status||400,{error:String(e.message||'Запрос не выполнен.').replace(/sk-[\w-]+/g,'[скрыто]')});}
}

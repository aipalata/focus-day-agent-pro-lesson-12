import {readdir,readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,relative} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const root=resolve(import.meta.dirname,'..');
const files=['README.md','Где что находится.txt','package.json','package-lock.json','.env.example','.gitignore','vercel.json'];
async function walk(dir){for(const entry of await readdir(resolve(root,dir),{withFileTypes:true})){const p=dir+'/'+entry.name;if(entry.isDirectory())await walk(p);else files.push(p);}}
for(const dir of ['src','api','public','tests','scripts','docs','examples','supabase'])await walk(dir);
files.sort();
const secrets=[];
for(const envFile of ['.env.local','.env.cloud.local']){
  try{for(const line of (await readFile(resolve(root,envFile),'utf8')).split('\n')){const m=line.match(/^([A-Z_]+)=(.*)$/);if(m&&/(KEY|TOKEN|SECRET|PASSWORD)$/.test(m[1])){const value=m[2].trim().replace(/^['"]|['"]$/g,'');if(value.length>20)secrets.push(value);}}}catch{}
}
const manifest=[];
for(const file of files){
  if(/(^|\/)(node_modules|data|\.git|\.vercel|archives)(\/|$)/.test(file)||file.includes('.env.')&&file!=='.env.example')throw Error('Forbidden path: '+file);
  const content=await readFile(resolve(root,file));
  if(secrets.some(secret=>content.includes(Buffer.from(secret)))||/sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{30,}/.test(content.toString()))throw Error('Secret detected in '+file);
  manifest.push({path:file,size:content.length,sha256:createHash('sha256').update(content).digest('hex')});
}
await writeFile(resolve(root,'docs/files-manifest.json'),JSON.stringify(manifest.filter(f=>f.path!=='docs/files-manifest.json'),null,2)+'\n');
if(!files.includes('docs/files-manifest.json'))files.push('docs/files-manifest.json');
const zip=resolve(root,'archives/focus-pro-12.zip');
await mkdir(resolve(root,'archives'),{recursive:true});
// A staging directory gives the archive one predictable top-level folder.
const {mkdtemp,cp,rm}=await import('node:fs/promises');
const stage=await mkdtemp('/tmp/focus-package-'),dest=resolve(stage,'focus-pro-12');await mkdir(dest);
for(const file of files){await mkdir(resolve(dest,file,'..'),{recursive:true});await cp(resolve(root,file),resolve(dest,file));}
try{
  await rm(zip,{force:true});
  // Python's ZIP writer marks non-ASCII names as UTF-8 for Finder and Windows.
  execFileSync('python3',['-c',"import pathlib,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED) as archive:\n for path in sorted(pathlib.Path('focus-pro-12').rglob('*')):\n  if path.is_file(): archive.write(path,path.as_posix())",zip],{cwd:stage});
  execFileSync('/usr/bin/unzip',['-t',zip]);
}finally{await rm(stage,{recursive:true,force:true});}
const bytes=await readFile(zip);await writeFile(resolve(root,'archives/SHA256.txt'),createHash('sha256').update(bytes).digest('hex')+'  focus-pro-12.zip\n');
console.log(JSON.stringify({zip,files:files.length,bytes:bytes.length,secretScan:'passed',sha256:createHash('sha256').update(bytes).digest('hex')}));

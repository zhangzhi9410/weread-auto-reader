'use strict';
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
http.createServer((req,res)=>{
  const pathname=new URL(req.url,'http://127.0.0.1').pathname;
  let file;
  if(pathname.startsWith('/web/reader/')) file=path.join(root,'tests/fixture.html');
  else if(/^\/extension\/(popup\.(html|css|js)|icons\/icon(16|48|128)\.png)$/.test(pathname)) file=path.join(root,'weread-auto-reader',pathname.slice('/extension/'.length));
  else {res.writeHead(404);res.end('Not found');return;}
  const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.png':'image/png'};
  res.writeHead(200,{'content-type':types[path.extname(file)],'cache-control':'no-store'});
  fs.createReadStream(file).pipe(res);
}).listen(8765,'127.0.0.1',()=>console.log('Fixture server http://127.0.0.1:8765'));

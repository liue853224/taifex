import json
mods=''.join(open(f,encoding='utf-8').read()+"\n" for f in ['indicators.js','levels.js','eval4.js','engine.js','backtest.js','market.js','positions.js','research.js'])
page=open('page.html',encoding='utf-8').read()
src=open('worker_src.js',encoding='utf-8').read().replace('/*__ENGINE__*/',mods)
lit=json.dumps(page,ensure_ascii=False).replace('\u2028','\\u2028').replace('\u2029','\\u2029')
import base64
icons={n:base64.b64encode(open(f'icons/icon-{n}.png','rb').read()).decode() for n in (32,180,192,512)}
import hashlib
iconv=hashlib.sha1(''.join(icons[n] for n in sorted(icons)).encode()).hexdigest()[:8]   # 圖示內容的版本號：換圖後網址跟著變，手機不會沿用舊快取
src=src.replace('__ICONS__',json.dumps(icons)).replace('__ICONV__',iconv)
open('worker.js','w',encoding='utf-8').write(src.replace('__PAGE__',lit).replace('__ICONV__',iconv))

import random,datetime
rnd=random.Random(5)
def third_wed(y,m):
    d=datetime.date(y,m,1);c=0
    while True:
        if d.weekday()==2:
            c+=1
            if c==3:return d
        d+=datetime.timedelta(days=1)
def ym_add(y,m,k):
    m+=k;y+=(m-1)//12;m=(m-1)%12+1;return y,m
fm=lambda t:'%d%02d'%t
H="交易日期,契約,到期月份(週別),開盤價,最高價,最低價,收盤價,漲跌價,漲跌%,成交量,結算價,未沖銷契約數,最後最佳買價,最後最佳賣價,歷史最高價,歷史最低價,是否因訊息面暫停交易,交易時段,價差對單式委託成交量"
days=[];p=11000.0;d=datetime.date(2023,6,1);spread={};k=0
while d<=datetime.date(2026,11,27):
    if d.weekday()<5:
        k+=1;ph=(k//80)%3;drift=[0.0018,-0.003,0.0025][ph]
        y,m=d.year,d.month;near=(y,m) if d<=third_wed(y,m) else ym_add(y,m,1);nxt=ym_add(*near,1)
        n_open=p*(1+rnd.gauss(0,0.002)); n_close=n_open*(1+rnd.gauss(0,0.006))
        o=n_close*(1+rnd.gauss(0,0.002)); c=o*(1+rnd.gauss(drift,0.011))
        h=max(o,c)*(1+abs(rnd.gauss(0,0.003)));l=min(o,c)*(1-abs(rnd.gauss(0,0.003)))
        nh=max(n_open,n_close)*(1+abs(rnd.gauss(0,0.002)));nl=min(n_open,n_close)*(1-abs(rnd.gauss(0,0.002)))
        v=int(90000*(1+rnd.gauss(0,.25))*(1.4 if abs(c-o)/o>0.015 else 1));nv=int(v*0.35)
        days.append(dict(d=d,near=near,nxt=nxt,o=o,h=h,l=l,c=c,v=v,no=n_open,nh=nh,nl=nl,nc=n_close,nv=nv,sp=spread.setdefault(nxt,rnd.choice([-60,-35,-15,10,25,40]))))
        p=c
    d+=datetime.timedelta(days=1)
lines=[H]
for i,x in enumerate(days):
    ds=x['d'].strftime('%Y/%m/%d');tw=third_wed(*x['near'])
    lines.append(f"{ds},TX,{fm(x['near'])}  ,{x['o']:.0f},{x['h']:.0f},{x['l']:.0f},{x['c']:.0f},0,0%,{x['v']},{x['c']:.0f},80000,-,-,-,-,,一般,10")
    sp=x['sp'];nv2=x['v']//25 if x['d']<tw-datetime.timedelta(days=1) else x['v']//2
    lines.append(f"{ds},TX,{fm(x['nxt'])}  ,{x['o']+sp:.0f},{x['h']+sp:.0f},{x['l']+sp:.0f},{x['c']+sp:.0f},0,0%,{nv2},-,-,-,-,-,-,,一般,0")
    lines.append(f"{ds},TX,{fm(x['near'])}W4,{x['o']:.0f},{x['h']:.0f},{x['l']:.0f},{x['c']+3:.0f},0,0%,{x['v']*2},-,-,-,-,-,-,,一般,0")
    if i+1<len(days):
        y=days[i+1];lines.append(f"{ds},TX,{fm(y['near'])}  ,{y['no']:.0f},{y['nh']:.0f},{y['nl']:.0f},{y['nc']:.0f},0,0%,{y['nv']},-,-,-,-,-,-,,盤後,0")
open('tests/fixtures/daily_cp950.csv','wb').write(("\r\n".join(lines)+"\r\n").encode('cp950'))
print(len(days),round(days[-1]['c']))

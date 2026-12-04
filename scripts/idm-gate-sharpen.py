"""
Final tuning axis. Chroma sharpening is in tension:
  exponent 1.0 -> Paperclip reads 2 states (right) but the library barely separates
  exponent 1.5 -> library separates well (+1.737) but Paperclip reads 6 states
Sweep it and find where BOTH hold: a two-chord vamp at 2-3 states, songs at 6+.
"""
import subprocess, numpy as np, os
FFMPEG="/Users/mmademann/Documents/Repos/vandelay/node_modules/ffmpeg-static/ffmpeg"
SR,FRAME,HOP=11025,4096,2048
BLOCK_SEC,WIN_SEC,WIN_HOP_SEC=1.5,13.0,4.0
A4=440.0
def dec(p):
    o=subprocess.run([FFMPEG,"-v","quiet","-i",p,"-f","f32le","-ac","1","-ar",str(SR),"-"],
                     capture_output=True,check=True).stdout
    return np.frombuffer(o,dtype=np.float32)
def pcm(sr,n):
    f=np.fft.rfftfreq(n,1.0/sr); M=np.zeros((12,len(f)))
    ok=(f>=55.0)&(f<=2100.0)
    M[np.round(69+12*np.log2(np.maximum(f[ok],1e-9)/A4)).astype(int)%12,np.where(ok)[0]]=1.0
    return M
M12=pcm(SR,FRAME); WIN=np.hanning(FRAME).astype(np.float32)
def spec(x):
    nf=1+(len(x)-FRAME)//HOP
    idx=np.arange(FRAME)[None,:]+(np.arange(nf)*HOP)[:,None]; idx=idx[idx[:,-1]<len(x)]
    seg=x[idx].astype(np.float64)*WIN
    E=np.sqrt((seg**2).mean(axis=1))
    S=np.log1p(np.abs(np.fft.rfft(seg,axis=1))*50.0)
    return np.maximum(S-np.median(S,axis=1,keepdims=True),0.0),E
def blocks(S,E,expo):
    C=S@M12.T; C=np.divide(C,np.maximum(C.sum(axis=1,keepdims=True),1e-12))
    if expo!=1.0:
        C=np.maximum(C-C.mean(axis=1,keepdims=True),0.0)**expo
        C=np.divide(C,np.maximum(C.sum(axis=1,keepdims=True),1e-12))
    per=max(1,int(round(BLOCK_SEC*SR/HOP))); nb=len(C)//per
    Cb=C[:nb*per].reshape(nb,per,12).mean(axis=1)
    Eb=E[:nb*per].reshape(nb,per).mean(axis=1)
    return np.divide(Cb,np.maximum(Cb.sum(axis=1,keepdims=True),1e-12)),Eb
def nstates(V,sim=0.92):
    cents,counts=[],[]
    n=V/np.maximum(np.linalg.norm(V,axis=1,keepdims=True),1e-12)
    for v in n:
        if cents:
            s=np.array([float(np.dot(v,k)) for k in cents]); j=int(np.argmax(s))
            if s[j]>=sim:
                cents[j]=(cents[j]*counts[j]+v)/(counts[j]+1)
                cents[j]/=max(np.linalg.norm(cents[j]),1e-12); counts[j]+=1; continue
        cents.append(v.copy()); counts.append(1)
    return len(cents)
ROOT="/Users/mmademann/Documents/Repos/vandelay/server/cache/"
CASES=[("Paperclip","bc-41e0730b0161","vamp: want 2-3"),
       ("Reich Marimbas","mLZelvSvh3A","drone: want 1-2"),
       ("DeepChord dc14","2ZukTGiUWz0","dub: want 1-3"),
       ("SCSI9 Acid","tqhHHo1kR10","dub: want 1-3"),
       ("Grieg Adagio","n1PofbP2iWE","song: want 5+"),
       ("Strauss","Se0HPsJex04","song: want 5+"),
       ("I Have Nothing","CVakY0T2CJo","song: want 5+"),
       ("Still The One","YFr_yFTFQV4","song: want 5+")]
pre={}
for lab,tid,_ in CASES:
    pre[lab]=spec(dec(ROOT+tid+".mp3"))
EXPOS=[1.0,1.1,1.2,1.3,1.5]
print("%-16s %-14s %s"%("track","expect"," ".join("e=%.1f"%e for e in EXPOS)))
print("-"*70)
res={}
for lab,tid,exp in CASES:
    S,E=pre[lab]; row=[]
    for e in EXPOS:
        C,Eb=blocks(S,E,e)
        bps=1.0/BLOCK_SEC; wl,wh=int(WIN_SEC*bps),max(1,int(WIN_HOP_SEC*bps))
        ns=[nstates(C[lo:lo+wl]) for lo in range(0,max(1,len(C)-wl),wh) if len(C[lo:lo+wl])>=4]
        row.append(float(np.median(ns)) if ns else -1)
    res[lab]=row
    print("%-16s %-14s %s"%(lab[:16],exp," ".join("%5.1f"%v for v in row)))
print("")
vamp=["Paperclip"]; drone=["Reich Marimbas","DeepChord dc14","SCSI9 Acid"]
song=["Grieg Adagio","Strauss","I Have Nothing","Still The One"]
print("%-8s %10s %10s %10s %10s"%("expo","vamp","drone","song","song-vamp gap"))
for i,e in enumerate(EXPOS):
    v=np.median([res[k][i] for k in vamp]); d=np.median([res[k][i] for k in drone])
    s=np.median([res[k][i] for k in song])
    print("%-8.1f %10.1f %10.1f %10.1f %10.1f"%(e,v,d,s,s-v))

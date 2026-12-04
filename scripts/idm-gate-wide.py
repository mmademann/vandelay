"""
Gate check, attempt 4. Adds the fix the diagnostic found.

The real defect under both earlier weaknesses was the CHROMA, not the scoring: summing raw
FFT magnitude gave a near-flat 12-bin vector (concentration 0.028 on Paperclip -- the right
notes were on top, but only just). Cosine similarity between two nearly-uniform vectors is
always high, which is why clustering collapsed 35 of 66 tracks to one chord; and a flat
vector is also why triad templates mis-split the same collection.

FIX: log-compress the spectrum, whiten it by subtracting the per-frame median (kills the
broadband floor), then sharpen the chroma by subtracting its own mean and raising to 1.5.
Paperclip's concentration goes 0.028 -> 0.192 and its top five become its actual pitch
collection (A F C D E).
"""
import io, os, subprocess, sys, json
import numpy as np

FFMPEG = "/Users/mmademann/Documents/Repos/vandelay/node_modules/ffmpeg-static/ffmpeg"
SR, FRAME, HOP = 11025, 4096, 2048
BLOCK_SEC, WIN_SEC, WIN_HOP_SEC = 1.5, 13.0, 4.0
A4 = 440.0

def decode(path):
    out = subprocess.run([FFMPEG, "-v", "quiet", "-i", path, "-f", "f32le",
                          "-ac", "1", "-ar", str(SR), "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.float32)

def pc_matrix(sr, nfft):
    f = np.fft.rfftfreq(nfft, 1.0 / sr)
    M = np.zeros((12, len(f)))
    ok = (f >= 55.0) & (f <= 2100.0)
    M[np.round(69 + 12 * np.log2(np.maximum(f[ok], 1e-9) / A4)).astype(int) % 12,
      np.where(ok)[0]] = 1.0
    return M

def blocks(x):
    M = pc_matrix(SR, FRAME)
    w = np.hanning(FRAME).astype(np.float32)
    nf = 1 + max(0, (len(x) - FRAME) // HOP)
    if nf < 2: return np.zeros((0, 12)), np.zeros(0)
    idx = np.arange(FRAME)[None, :] + (np.arange(nf) * HOP)[:, None]
    idx = idx[idx[:, -1] < len(x)]
    seg = x[idx].astype(np.float64) * w
    E = np.sqrt((seg ** 2).mean(axis=1))
    mag = np.abs(np.fft.rfft(seg, axis=1))
    S = np.log1p(mag * 50.0)
    S = np.maximum(S - np.median(S, axis=1, keepdims=True), 0.0)   # whiten
    C = S @ M.T
    C = np.divide(C, np.maximum(C.sum(axis=1, keepdims=True), 1e-12))
    C = np.maximum(C - C.mean(axis=1, keepdims=True), 0.0) ** 1.5   # sharpen
    C = np.divide(C, np.maximum(C.sum(axis=1, keepdims=True), 1e-12))
    per = max(1, int(round(BLOCK_SEC * SR / HOP)))
    nb = len(C) // per
    if nb < 1: return np.zeros((0, 12)), np.zeros(0)
    Cb = C[:nb * per].reshape(nb, per, 12).mean(axis=1)
    Eb = E[:nb * per].reshape(nb, per).mean(axis=1)
    return np.divide(Cb, np.maximum(Cb.sum(axis=1, keepdims=True), 1e-12)), Eb

def concentration(c):
    p = np.maximum(c, 1e-12); p = p / p.sum()
    return 1.0 + float(np.sum(p * np.log(p))) / np.log(12.0)

def states(c, sim):
    cents, counts = [], []
    n = c / np.maximum(np.linalg.norm(c, axis=1, keepdims=True), 1e-12)
    for v in n:
        if cents:
            sims = n[:0]
            sims = np.array([float(np.dot(v, k)) for k in cents])
            j = int(np.argmax(sims))
            if sims[j] >= sim:
                cents[j] = (cents[j] * counts[j] + v) / (counts[j] + 1)
                cents[j] /= max(np.linalg.norm(cents[j]), 1e-12)
                counts[j] += 1; continue
        cents.append(v.copy()); counts.append(1)
    return len(cents), max(counts) / len(n)

def analyse(path, sim):
    x = decode(path)
    C, E = blocks(x)
    bps = 1.0 / BLOCK_SEC
    wlen, whop = int(WIN_SEC * bps), max(1, int(WIN_HOP_SEC * bps))
    if len(C) < wlen + 1: return None
    out = []
    for lo in range(0, len(C) - wlen, whop):
        c, e = C[lo:lo + wlen], E[lo:lo + wlen]
        d = np.abs(np.diff(c, axis=0)).sum(axis=1) * 0.5
        stasis = 1.0 - float(d.mean())
        nst, top = states(c, sim)
        mc = c.mean(axis=0); mc = mc / max(mc.sum(), 1e-12)
        conc = concentration(mc)
        root = int(np.argmax(mc))
        ltp = c[:, (root + 11) % 12] / np.maximum(c.mean(axis=1), 1e-12)
        lt_raw = float((ltp > 1.15).mean())
        lt = lt_raw * min(1.0, conc / 0.22)
        out.append((stasis, nst, top, lt, float(e.mean()), conc, lt_raw))
    a = np.array(out)
    en = a[:, 4]; peak = max(en.max(), 1e-12)
    L = (en / peak) >= 0.35
    if not L.any(): L = np.ones(len(a), bool)
    m = lambda i: float(np.median(a[L, i]))
    return dict(stasis=m(0), distinct=m(1), top=m(2), lt=m(3), conc=m(5), lt_raw=m(6))

def score(r):
    return r["stasis"] * 2.0 - (r["distinct"] / 8.0) * 2.0 + r["top"] * 1.0 - r["lt"] * 1.0

if __name__ == "__main__":
    TRACKS = json.load(io.open(sys.argv[1], encoding="utf-8"))
    sweep = [float(v) for v in sys.argv[2].split(",")]
    cache = {}
    for i, t in enumerate(TRACKS):
        sys.stderr.write("\r[%d/%d] %-38s" % (i+1, len(TRACKS), t["label"][:38])); sys.stderr.flush()
        x = decode(t["path"]); C, E = blocks(x); cache[t["label"]] = (C, E, t.get("expect","?"))
    sys.stderr.write("\r%-60s\n" % "decoded")

    bps = 1.0 / BLOCK_SEC
    wlen, whop = int(WIN_SEC * bps), max(1, int(WIN_HOP_SEC * bps))
    print("\n%-6s %8s %8s %8s   %s" % ("sim", "states_S", "states_C", "gap", "verdict"))
    print("-" * 62)
    best = None
    allres = {}
    for sim in sweep:
        rows = []
        for lab, (C, E, exp) in cache.items():
            if len(C) < wlen + 1: continue
            out = []
            for lo in range(0, len(C) - wlen, whop):
                c, e = C[lo:lo+wlen], E[lo:lo+wlen]
                d = np.abs(np.diff(c, axis=0)).sum(axis=1) * 0.5
                nst, top = states(c, sim)
                mc = c.mean(axis=0); mc = mc / max(mc.sum(), 1e-12)
                conc = concentration(mc); root = int(np.argmax(mc))
                ltp = c[:, (root+11)%12] / np.maximum(c.mean(axis=1), 1e-12)
                ltr = float((ltp > 1.15).mean())
                out.append((1.0-float(d.mean()), nst, top, ltr*min(1.0,conc/0.22),
                            float(e.mean()), conc, ltr))
            a = np.array(out); en = a[:,4]; L = (en/max(en.max(),1e-12)) >= 0.35
            if not L.any(): L = np.ones(len(a), bool)
            m = lambda i: float(np.median(a[L,i]))
            r = dict(label=lab, expect=exp, stasis=m(0), distinct=m(1), top=m(2),
                     lt=m(3), conc=m(5), lt_raw=m(6))
            r["score"] = score(r); rows.append(r)
        S = [r["distinct"] for r in rows if r["expect"]=="static"]
        Cc= [r["distinct"] for r in rows if r["expect"]=="cadence"]
        n1 = sum(1 for r in rows if r["distinct"] <= 1.0)
        gap = (np.median(Cc)-np.median(S)) if S and Cc else float("nan")
        print("%-6.2f %8.1f %8.1f %8.1f   %d/%d tracks collapse to 1 state"
              % (sim, np.median(S) if S else -1, np.median(Cc) if Cc else -1, gap, n1, len(rows)))
        allres[sim] = rows
    json.dump({str(k): v for k, v in allres.items()},
              io.open(sys.argv[3], "w", encoding="utf-8"), ensure_ascii=False, indent=1)

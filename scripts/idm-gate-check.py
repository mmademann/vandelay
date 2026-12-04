"""
Gate check, attempt 2.

Attempt 1 measured chroma change between adjacent 186ms frames and separated nothing
(gap +0.002). Diagnosis: harmony moves over SECONDS. Frame-to-frame distance measures
texture jitter, which every recording has in roughly equal amount.

This version:
  - averages chroma into ~1.5s BLOCKS (about a half-bar at these tempos), then measures
    movement between blocks;
  - adds a "how many distinct chords" count, which is closer to what the ear does;
  - measures pull as leading-tone EVENTS against the window's key, not as a mean.
"""
import io, os, subprocess, sys, json
import numpy as np

FFMPEG = "/Users/mmademann/Documents/Repos/vandelay/node_modules/ffmpeg-static/ffmpeg"
SR, FRAME, HOP = 11025, 4096, 2048
BLOCK_SEC = 1.5
WIN_SEC, WIN_HOP_SEC = 13.0, 4.0
A4 = 440.0

def decode(path):
    out = subprocess.run([FFMPEG, "-v", "quiet", "-i", path, "-f", "f32le",
                          "-ac", "1", "-ar", str(SR), "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.float32)

def pc_map(sr, nfft):
    freqs = np.fft.rfftfreq(nfft, 1.0 / sr)
    pc = np.full(len(freqs), -1, dtype=np.int32)
    ok = (freqs >= 55.0) & (freqs <= 2100.0)
    pc[ok] = np.round(69 + 12 * np.log2(np.maximum(freqs[ok], 1e-9) / A4)).astype(np.int32) % 12
    return pc

def blocks(x, sr=SR):
    """Chroma averaged into BLOCK_SEC blocks, L1-normalised, + block RMS."""
    pc = pc_map(sr, FRAME)
    win = np.hanning(FRAME).astype(np.float32)
    nf = 1 + max(0, (len(x) - FRAME) // HOP)
    per = max(1, int(round(BLOCK_SEC * sr / HOP)))
    nb = nf // per
    C = np.zeros((nb, 12)); E = np.zeros(nb)
    for b in range(nb):
        acc = np.zeros(12); e = 0.0
        for j in range(per):
            i = b * per + j
            seg = x[i * HOP: i * HOP + FRAME]
            if len(seg) < FRAME: break
            e += float(np.mean(seg.astype(np.float64) ** 2))
            mag = np.abs(np.fft.rfft(seg * win))
            for k in range(12):
                acc[k] += mag[pc == k].sum()
        E[b] = np.sqrt(e / per)
        s = acc.sum()
        C[b] = acc / s if s > 0 else acc
    return C, E

MAJ = np.array([1,0,0,0,1,0,0,1,0,0,0,0], float)   # root, M3, P5
MIN = np.array([1,0,0,1,0,0,0,1,0,0,0,0], float)   # root, m3, P5

def chord_of(c):
    """Best (root, quality) template match for one block's chroma."""
    best, bi, bq = -1e9, 0, "M"
    for r in range(12):
        for tmpl, q in ((MAJ, "M"), (MIN, "m")):
            t = np.roll(tmpl, r); t = t / t.sum()
            sc = float(np.dot(c, t))
            if sc > best: best, bi, bq = sc, r, q
    return bi, bq

def metrics(C, E, lo, hi):
    c, e = C[lo:hi], E[lo:hi]
    if len(c) < 4: return None

    # movement between musical blocks (not frames)
    cn = c / np.maximum(c.sum(axis=1, keepdims=True), 1e-12)
    d = np.abs(np.diff(cn, axis=0)).sum(axis=1) * 0.5
    stasis = 1.0 - float(np.mean(d))

    # how many distinct chords does the ear get in this window?
    ch = [chord_of(x) for x in cn]
    distinct = len(set(ch))
    # dominance of the single most common chord
    from collections import Counter
    top = Counter(ch).most_common(1)[0][1] / len(ch)

    # pull: leading-tone EVENTS against the window's own tonic
    mean_c = cn.mean(axis=0); mean_c /= max(mean_c.sum(), 1e-12)
    root = int(np.argmax(mean_c))
    lt = (root + 11) % 12
    fifth = (root + 7) % 12
    lt_series = cn[:, lt] / np.maximum(cn.mean(axis=1), 1e-12)   # relative prominence
    lt_events = float(np.mean(lt_series > 1.15))
    # V -> I motion: a block whose chord is the dominant followed by one on the tonic
    v_to_i = 0
    for i in range(len(ch) - 1):
        if ch[i][0] == fifth and ch[i + 1][0] == root:
            v_to_i += 1
    cadence_rate = v_to_i / max(1, len(ch) - 1)

    return dict(stasis=stasis, distinct=distinct, top=top,
                lt=lt_events, cad=cadence_rate,
                energy=float(np.mean(e)), root=root)

def analyse(path, label, expect):
    x = decode(path)
    C, E = blocks(x)
    bps = 1.0 / BLOCK_SEC
    wlen, whop = int(WIN_SEC * bps), max(1, int(WIN_HOP_SEC * bps))
    rows = []
    for lo in range(0, max(1, len(C) - wlen), whop):
        m = metrics(C, E, lo, lo + wlen)
        if m: m["t"] = lo * BLOCK_SEC; rows.append(m)
    if not rows: return None
    g = lambda k: np.array([r[k] for r in rows])
    en = g("energy"); peak = max(en.max(), 1e-12)
    return dict(label=label, expect=expect, rows=rows, en=en,
                loud=(en / peak >= 0.35),
                st=g("stasis"), dis=g("distinct"), top=g("top"),
                lt=g("lt"), cad=g("cad"))

if __name__ == "__main__":
    TRACKS = json.load(io.open(sys.argv[1], encoding="utf-8"))
    res = []
    for t in TRACKS:
        if not os.path.exists(t["path"]): print("MISSING", t["path"]); continue
        r = analyse(t["path"], t["label"], t["expect"])
        if r: res.append(r)

    print("\n%-32s %-8s %7s %7s %7s %7s %7s" %
          ("track", "expect", "stasis", "chords", "top%", "leadtn", "V-I"))
    print("-" * 82)
    for r in res:
        L = r["loud"] if r["loud"].any() else np.ones(len(r["st"]), bool)
        print("%-32s %-8s %7.3f %7.2f %7.3f %7.3f %7.3f" %
              (r["label"][:32], r["expect"],
               float(np.median(r["st"][L])), float(np.median(r["dis"][L])),
               float(np.median(r["top"][L])), float(np.median(r["lt"][L])),
               float(np.median(r["cad"][L]))))

    hi = [r for r in res if r["expect"] == "static"]
    lo = [r for r in res if r["expect"] == "cadence"]
    def med(g, k):
        return float(np.median(np.concatenate(
            [r[k][r["loud"]] if r["loud"].any() else r[k] for r in g])))
    print("")
    for k, name, want in (("st","STASIS","static higher"), ("dis","DISTINCT CHORDS","static LOWER"),
                          ("top","TOP CHORD SHARE","static higher"), ("lt","LEADING TONE","static LOWER"),
                          ("cad","V-I CADENCE","static LOWER")):
        a, b = med(hi, k), med(lo, k)
        print("%-18s static=%7.3f  cadence=%7.3f  gap=%+7.3f   (want %s)" % (name, a, b, a - b, want))

    print("\nSILENCE CHECK")
    for r in res:
        q = int(np.argmin(r["en"])); peak = max(r["en"].max(), 1e-12)
        print("  %-30s quietest t=%6.1fs energy=%5.1f%%  stasis=%.3f  chords=%.0f  (median stasis %.3f)"
              % (r["label"][:30], r["rows"][q]["t"], 100*r["en"][q]/peak,
                 r["st"][q], r["dis"][q], float(np.median(r["st"]))))

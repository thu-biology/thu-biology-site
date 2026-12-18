"""一次性：掃描專任教師全部發表中描述新分類群的論文（候選清單，需人工確認）"""
import json, re, time, urllib.parse, urllib.request, urllib.error
from update_publications import get_json, norm_doi, MAILTO

PAT = re.compile(r"\b(?:sp|spp|gen|fam|subfam|subsp|var|f|ord|cl)\.?\s*(?:et\s+\w+\.?\s*)?nov\b|\bnov\.\s*(?:sp|gen)\b|\bsp\.\s*n\.|"
                 r"\bnew (?:species|genus|genera|subspecies|taxa|taxon|family|subfamily|order|class)\b|"
                 r"\bnovel (?:species|genus|genera)\b|\bdescribed? (?:herein )?as new\b|\bare described\b|\bis described\b", re.I)

def get(url, headers=None):
    w = 5
    for _ in range(8):
        try:
            return get_json(url, headers)
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503):
                time.sleep(w); w *= 2; continue
            raise
    raise RuntimeError("retries exhausted " + url)

def abstract(inv):
    if not inv: return ""
    pos = sorted((p, w) for w, ps in inv.items() for p in ps)
    return " ".join(w for _, w in pos)

def works(filt):
    cur, out = "*", []
    while cur:
        q = urllib.parse.urlencode({"filter": filt, "per_page": 200, "cursor": cur, "mailto": MAILTO,
            "select": "id,doi,title,publication_year,type,primary_location,abstract_inverted_index,authorships"})
        r = get("https://api.openalex.org/works?" + q)
        out += r["results"]; cur = r["meta"].get("next_cursor")
        if not r["results"]: break
        time.sleep(0.3)
    return out

people = json.load(open("data/people.json"))["faculty"]
res = []
for f in people:
    s = f.get("scholar") or {}
    seen, cands, n = set(), [], 0
    filts = []
    if s.get("openalex"): filts.append("author.id:" + "|".join(s["openalex"]))
    if s.get("orcid"): filts.append("author.orcid:https://orcid.org/" + s["orcid"])
    ids = set(s.get("openalex") or [])
    for flt in filts:
        for w in works(flt):
            if w["id"] in seen: continue
            seen.add(w["id"]); n += 1
            t = w.get("title") or ""; a = abstract(w.get("abstract_inverted_index"))
            m = PAT.search(t) or PAT.search(a)
            if not m: continue
            txt = t + " || " + a
            snips = [txt[max(0, x.start()-120): x.end()+120] for x in PAT.finditer(txt)][:3]
            auths = w.get("authorships") or []
            pos = next((i+1 for i, au in enumerate(auths) if ((au.get("author") or {}).get("id") or "").split("/")[-1] in ids
                        or (s.get("orcid") and s["orcid"] in ((au.get("author") or {}).get("orcid") or ""))), None)
            src = ((w.get("primary_location") or {}).get("source") or {}) or {}
            cands.append({"y": w.get("publication_year"), "t": t, "doi": norm_doi(w.get("doi")), "j": src.get("display_name",""),
                          "type": w.get("type"), "pos": pos, "na": len(auths), "snip": snips})
    # ORCID 清單補標題比對
    if s.get("orcid"):
        try:
            d = get(f"https://pub.orcid.org/v3.0/{s['orcid']}/works", {"Accept": "application/json"})
            dois = {c["doi"] for c in cands}
            for g in d.get("group", []):
                sm = g["work-summary"][0]
                t = (((sm.get("title") or {}).get("title") or {}).get("value") or "")
                if PAT.search(t):
                    doi = ""
                    for e in (sm.get("external-ids") or {}).get("external-id", []):
                        if e.get("external-id-type") == "doi": doi = norm_doi(e.get("external-id-value"))
                    if doi and doi in dois: continue
                    y = (((sm.get("publication-date") or {}).get("year") or {}).get("value"))
                    cands.append({"y": y, "t": t, "doi": doi, "j": "", "src": "orcid", "snip": []})
        except Exception as e:
            print("orcid fail", f["slug"], e)
    res.append({"slug": f["slug"], "name": f["name"], "group": f.get("group"), "n_works": n, "cands": cands})
    print(f["slug"], n, len(cands), flush=True)

blob = json.dumps(res, ensure_ascii=False)
for i in range(0, len(blob), 20000):
    print("JSONOUT", i, blob[i:i+20000])

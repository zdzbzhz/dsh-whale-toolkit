#!/usr/bin/env python3
"""生成桌宠预缩小 sprites（PIL LANCZOS，2× large 显示宽度），并写回 pet.json 的 sprites 映射。

用法：python scripts/make-pet-sprites.py [web/pet/packs]
- 原图（assets/）保持不动；每张图缩到 natural * (targetCanvasW / canvas.w)。
- targetCanvasW = round(520 * displayScale * 2)：large 尺寸 520px 宽 × 2 倍像素密度。
- 输出到 <pack>/sprites/<原文件名>；pet.json 增加 "sprites": { "assets/x.png": "sprites/x.png" }。
"""
import json
import os
import sys

from PIL import Image

LARGE_WIDTH = 520
DPR = 2


def collect_rels(pack):
    rels = []

    def add(v):
        if isinstance(v, str):
            if v not in rels:
                rels.append(v)
        elif isinstance(v, dict):
            for key in ("src", "pressedSrc"):
                s = v.get(key)
                if isinstance(s, str) and s not in rels:
                    rels.append(s)

    layers = pack.get("layers") or {}
    for k in layers:
        add(layers[k])
    exprs = pack.get("expressions") or {}
    for k in exprs:
        add(exprs[k])
    return rels


def process_pack(pack_dir):
    pet_path = os.path.join(pack_dir, "pet.json")
    with open(pet_path, encoding="utf-8") as f:
        pack = json.load(f)
    cv = pack.get("canvas") or {"w": 1392, "h": 1200}
    ds = pack.get("displayScale")
    if not isinstance(ds, (int, float)) or not (0.4 <= ds <= 2.5):
        ds = 1
    target_w = round(LARGE_WIDTH * ds * DPR)
    k = target_w / float(cv["w"])
    sprites_dir = os.path.join(pack_dir, "sprites")
    os.makedirs(sprites_dir, exist_ok=True)
    # 清掉旧 sprite（换过素材/拆过层后不留下孤儿文件）
    for old in os.listdir(sprites_dir):
        old_path = os.path.join(sprites_dir, old)
        if os.path.isfile(old_path):
            os.remove(old_path)
    mapping = {}
    for rel in collect_rels(pack):
        src = os.path.normpath(os.path.join(pack_dir, rel.replace("/", os.sep)))
        if not os.path.isfile(src):
            print("  missing:", rel)
            continue
        out_rel = "sprites/" + os.path.basename(rel)
        out = os.path.join(pack_dir, out_rel.replace("/", os.sep))
        with Image.open(src) as im:
            im = im.convert("RGBA")
            w = max(1, round(im.width * k))
            h = max(1, round(im.height * k))
            res = im.resize((w, h), Image.LANCZOS)
        res.save(out, "PNG", optimize=True)
        mapping[rel] = out_rel
        print("  %s -> %s (%dx%d)" % (rel, out_rel, w, h))
    pack["sprites"] = mapping
    # 角色实际渲染框（base + 所有表情图 alpha 包围盒的并集，canvas 坐标）：
    # 气泡按它定位到本体/头顶上方，不按整块 canvas 顶边。
    def layer_rect(v, fallback=None):
        if isinstance(v, str):
            f = fallback or {"x": 0, "y": 0, "w": cv["w"], "h": cv["h"]}
            return {"src": v, "x": f["x"], "y": f["y"], "w": f["w"], "h": f["h"]}
        return {
            "src": v["src"],
            "x": v.get("x", 0),
            "y": v.get("y", 0),
            "w": v.get("w", cv["w"]),
            "h": v.get("h", cv["h"]),
        }

    base_rect = layer_rect(pack["layers"]["base"])
    rects = [base_rect] + [layer_rect(v, base_rect) for v in (pack.get("expressions") or {}).values()]
    union = None
    for r in rects:
        src = os.path.normpath(os.path.join(pack_dir, r["src"].replace("/", os.sep)))
        if not os.path.isfile(src):
            continue
        with Image.open(src) as im:
            bb = im.convert("RGBA").getbbox()
            if not bb:
                continue
            sx = r["w"] / float(im.width)
            sy = r["h"] / float(im.height)
            x0 = r["x"] + bb[0] * sx
            y0 = r["y"] + bb[1] * sy
            x1 = r["x"] + bb[2] * sx
            y1 = r["y"] + bb[3] * sy
            union = [x0, y0, x1, y1] if union is None else [min(union[0], x0), min(union[1], y0), max(union[2], x1), max(union[3], y1)]
    if union:
        pack["body"] = {
            "x": round(union[0]),
            "y": round(union[1]),
            "w": round(union[2] - union[0]),
            "h": round(union[3] - union[1]),
        }
        print("  body:", pack["body"])
    with open(pet_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(pack, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return len(mapping)


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "web", "pet", "packs")
    root = os.path.abspath(root)
    for name in sorted(os.listdir(root)):
        d = os.path.join(root, name)
        if not os.path.isfile(os.path.join(d, "pet.json")):
            continue
        print("pack:", name)
        n = process_pack(d)
        print("  sprites:", n)


if __name__ == "__main__":
    main()

"""生成 LinguaFlow 图标（16/48/128 PNG），纯标准库实现，4x 超采样抗锯齿。"""
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "icons")
SS = 4  # 超采样倍数


def lerp(a, b, t):
    return a + (b - a) * t


def rounded_rect(x, y, w, h, r, px, py):
    """点 (px,py) 是否在圆角矩形内"""
    if px < x or px > x + w or py < y or py > y + h:
        return False
    cx = min(max(px, x + r), x + w - r)
    cy = min(max(py, y + r), y + h - r)
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r


def in_triangle(px, py, p1, p2, p3):
    def sign(a, b, c):
        return (a[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (a[1] - c[1])

    d1 = sign((px, py), p1, p2)
    d2 = sign((px, py), p2, p3)
    d3 = sign((px, py), p3, p1)
    has_neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    has_pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (has_neg and has_pos)


def build(size):
    S = size * SS
    bg_top = (37, 99, 235)      # #2563eb
    bg_bottom = (109, 40, 217)  # #6d28d9
    white = (255, 255, 255)
    line_color = (37, 99, 235)

    margin = S * 0.02
    radius = S * 0.235

    # 气泡几何
    bx = S * 0.15
    by = S * 0.24
    bw = S * 0.70
    bh = S * 0.44
    br = S * 0.14
    tail = [
        (S * 0.30, by + bh - S * 0.02),
        (S * 0.335, S * 0.845),
        (S * 0.44, by + bh - S * 0.02),
    ]

    # 气泡内两条“字幕”线
    l1_x1 = bx + bw * 0.16
    l1_x2 = bx + bw * 0.84
    l1_y1 = by + bh * 0.32
    l1_y2 = by + bh * 0.47
    l2_x1 = bx + bw * 0.16
    l2_x2 = bx + bw * 0.66
    l2_y1 = by + bh * 0.60
    l2_y2 = by + bh * 0.75

    rows = []
    for py in range(S):
        row = bytearray()
        t = py / (S - 1)
        base = (
            int(lerp(bg_top[0], bg_bottom[0], t)),
            int(lerp(bg_top[1], bg_bottom[1], t)),
            int(lerp(bg_top[2], bg_bottom[2], t)),
        )
        for px in range(S):
            if not rounded_rect(margin, margin, S - 2 * margin, S - 2 * margin, radius, px, py):
                row += bytes((0, 0, 0, 0))
                continue

            # 白边（极细，提升对比）
            col = base
            in_bubble = rounded_rect(bx, by, bw, bh, br, px, py) or in_triangle(px, py, *tail)
            if in_bubble:
                col = white
                if l1_x1 <= px <= l1_x2 and l1_y1 <= py <= l1_y2:
                    col = line_color
                elif l2_x1 <= px <= l2_x2 and l2_y1 <= py <= l2_y2:
                    col = line_color

            row += bytes((col[0], col[1], col[2], 255))
        rows.append(row)

    # 下采样
    final = []
    for oy in range(size):
        row = bytearray()
        for ox in range(size):
            r = g = b = a = 0
            for dy in range(SS):
                src = rows[oy * SS + dy]
                for dx in range(SS):
                    i = (ox * SS + dx) * 4
                    r += src[i]
                    g += src[i + 1]
                    b += src[i + 2]
                    a += src[i + 3]
            n = SS * SS
            row += bytes((r // n, g // n, b // n, a // n))
        final.append(row)
    return final


def write_png(path, size, rows):
    raw = b"".join(b"\x00" + bytes(r) for r in rows)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    os.makedirs(OUT_DIR, exist_ok=True)
    for s in (16, 48, 128):
        write_png(os.path.join(OUT_DIR, f"icon-{s}.png"), s, build(s))
        print(f"generated icon-{s}.png")

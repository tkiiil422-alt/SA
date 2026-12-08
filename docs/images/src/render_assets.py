"""
一键重新生成 SuperAgent 3.0 项目展示静态图（PNG）与核心功能演示动图（GIF）。

依赖：
  - 本机 Google Chrome / Edge 浏览器
  - Python 3 + playwright + Pillow

用法：
  python docs/images/src/render_assets.py
"""
from io import BytesIO
from pathlib import Path
from PIL import Image
from playwright.sync_api import sync_playwright

SRC_DIR = Path(__file__).resolve().parent
OUT_DIR = SRC_DIR.parent

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
]


def find_browser() -> str | None:
    for path in CHROME_CANDIDATES:
        if Path(path).exists():
            return path
    return None


STATIC_JOBS = [
    ("banner.html", "banner.png", 1600, 520),
    ("features.html", "features.png", 1600, 1180),
    ("architecture.html", "architecture.png", 1600, 1120),
]

GIF_JOBS = [
    ("demo-workbench.html", "demo-workbench.gif", 960, 560, 64, 95, 1500),
    ("demo-hub-plugins.html", "demo-hub-plugins.gif", 960, 560, 60, 95, 1500),
    ("demo-director-safety.html", "demo-director-safety.gif", 960, 560, 64, 95, 1500),
    ("demo-tools-gateway.html", "demo-tools-gateway.gif", 960, 560, 60, 95, 1500),
]


def build_shared_palette(rgb_frames: list[Image.Image]) -> Image.Image:
    """从多个代表性关键帧拼接采样，构建 256 色全局调色板，消除帧间闪烁并最大化 GIF 压缩率。"""
    n = len(rgb_frames)
    sample_indices = sorted({0, n // 5, (2 * n) // 5, (3 * n) // 5, (4 * n) // 5, n - 1})
    samples = [rgb_frames[i] for i in sample_indices]
    w, h = samples[0].size
    strip = Image.new("RGB", (w, h * len(samples)))
    for idx, frame in enumerate(samples):
        strip.paste(frame, (0, idx * h))
    return strip.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)


def render_gif(page, html_path: Path, out_path: Path, width: int, height: int, num_frames: int, frame_ms: int, end_hold_ms: int) -> None:
    page.set_viewport_size({"width": width, "height": height})
    page.goto(html_path.as_uri(), wait_until="load")

    rgb_frames: list[Image.Image] = []
    for i in range(num_frames):
        t = i / (num_frames - 1)
        page.evaluate("t => window.renderFrame(t)", t)
        png_bytes = page.screenshot(type="png")
        img = Image.open(BytesIO(png_bytes)).convert("RGB")
        rgb_frames.append(img)

    palette_img = build_shared_palette(rgb_frames)
    quantized: list[Image.Image] = []
    durations: list[int] = []

    for i, frame in enumerate(rgb_frames):
        q = frame.quantize(palette=palette_img, dither=Image.Dither.NONE)
        # 跳过与上一帧像素完全一致的冗余帧，直接累加时长以显著缩小体积
        if quantized and q.tobytes() == quantized[-1].tobytes():
            durations[-1] += frame_ms
        else:
            quantized.append(q)
            durations.append(frame_ms)

    # 在最后一帧（交付高潮画面）增加停留时间，方便用户阅读
    durations[-1] += end_hold_ms

    quantized[0].save(
        out_path,
        save_all=True,
        append_images=quantized[1:],
        duration=durations,
        loop=0,
        optimize=True,
    )
    kb = out_path.stat().st_size / 1024
    total_sec = sum(durations) / 1000
    print(f"[GIF] {out_path.name:28s} {width}x{height}  unique_frames={len(quantized):2d}/{num_frames}  loop={total_sec:.1f}s  size={kb:6.1f} KB")


def main() -> None:
    browser_path = find_browser()
    launch_kwargs = {"headless": True}
    if browser_path:
        launch_kwargs["executable_path"] = browser_path

    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs)
        page = browser.new_page(device_scale_factor=1)

        for html_name, png_name, w, h in STATIC_JOBS:
            html_path = SRC_DIR / html_name
            out_path = OUT_DIR / png_name
            page.set_viewport_size({"width": w, "height": h})
            page.goto(html_path.as_uri(), wait_until="load")
            page.screenshot(path=str(out_path), type="png")
            kb = out_path.stat().st_size / 1024
            print(f"[PNG] {out_path.name:28s} {w}x{h}  size={kb:6.1f} KB")

        for html_name, gif_name, w, h, frames, ms, hold in GIF_JOBS:
            render_gif(page, SRC_DIR / html_name, OUT_DIR / gif_name, w, h, frames, ms, hold)

        browser.close()


if __name__ == "__main__":
    main()

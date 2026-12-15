#!/usr/bin/env python3
"""
纯本地离线微信语音转文字工具（SILK / AMR / WAV / OGG / MP3 -> SenseVoiceSmall int8）。
零联网请求，全部识别过程在宿主机本地 CPU 执行。
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave


TAG_RE = re.compile(r"<\|[^|]+\|>")


def find_ffmpeg():
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.exists(exe):
            return exe
    except Exception:
        pass
    return shutil.which("ffmpeg")


def resolve_model_files(model_dir: str):
    int8_path = os.path.join(model_dir, "model.int8.onnx")
    fp32_path = os.path.join(model_dir, "model.onnx")
    tokens_path = os.path.join(model_dir, "tokens.txt")
    model_path = int8_path if os.path.exists(int8_path) else (fp32_path if os.path.exists(fp32_path) else "")
    return model_path, tokens_path


def run_check(model_dir: str) -> dict:
    missing = []
    for pkg in ("sherpa_onnx", "pilk", "numpy"):
        try:
            __import__(pkg)
        except Exception as exc:
            missing.append(f"python:{pkg} ({exc})")

    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        missing.append("ffmpeg (imageio-ffmpeg or PATH)")

    model_path, tokens_path = resolve_model_files(model_dir)
    if not model_path:
        missing.append(f"model ({os.path.join(model_dir, 'model.int8.onnx')})")
    if not os.path.exists(tokens_path):
        missing.append(f"tokens ({tokens_path})")

    return {
        "ok": len(missing) == 0,
        "modelDir": model_dir,
        "modelPath": model_path or None,
        "ffmpeg": ffmpeg or None,
        "missing": missing,
    }


def decode_silk_to_16k(in_path: str):
    import numpy as np  # type: ignore
    import pilk  # type: ignore

    with open(in_path, "rb") as fh:
        raw = fh.read()

    with tempfile.TemporaryDirectory(prefix="sa-silk-") as tmp:
        src_path = in_path
        # 部分客户端带有一个前导 \x02 字节；若直接解码失败则自动剥离重试一次
        pcm_path = os.path.join(tmp, "out.pcm")
        try:
            pilk.decode(src_path, pcm_path)
        except Exception:
            if raw.startswith(b"\x02#!SILK_V3"):
                stripped = os.path.join(tmp, "stripped.silk")
                with open(stripped, "wb") as out:
                    out.write(raw[1:])
                pilk.decode(stripped, pcm_path)
            else:
                raise

        with open(pcm_path, "rb") as pf:
            pcm_bytes = pf.read()

    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)

    pcm_24k = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
    if len(pcm_24k) <= 1:
        return pcm_24k
    # 微信 SILK 默认采样率为 24000 Hz，重采样至 SenseVoice 所需的 16000 Hz
    target_len = max(1, int(round(len(pcm_24k) * 16000.0 / 24000.0)))
    x_old = np.arange(len(pcm_24k), dtype=np.float64)
    x_new = np.linspace(0.0, len(pcm_24k) - 1, target_len, dtype=np.float64)
    return np.interp(x_new, x_old, pcm_24k).astype(np.float32)


def decode_with_ffmpeg_to_16k(in_path: str):
    import numpy as np  # type: ignore

    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("缺少 ffmpeg 解码器（未找到 imageio-ffmpeg 或系统 ffmpeg）")

    with tempfile.TemporaryDirectory(prefix="sa-ffm-") as tmp:
        pcm_path = os.path.join(tmp, "out16k.pcm")
        proc = subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", in_path, "-ar", "16000", "-ac", "1", "-f", "s16le", pcm_path],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or f"ffmpeg 转换失败（退出码 {proc.returncode}）")
        with open(pcm_path, "rb") as pf:
            pcm_bytes = pf.read()

    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0


def load_audio_16k(in_path: str):
    import numpy as np  # type: ignore

    with open(in_path, "rb") as fh:
        head = fh.read(16)

    if head.startswith(b"#!SILK_V3") or head.startswith(b"\x02#!SILK_V3"):
        return decode_silk_to_16k(in_path)

    if head.startswith(b"RIFF") and head[8:12] == b"WAVE":
        try:
            with wave.open(in_path, "rb") as wf:
                if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                    frames = wf.readframes(wf.getnframes())
                    if not frames:
                        return np.zeros(0, dtype=np.float32)
                    return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        except Exception:
            pass

    return decode_with_ffmpeg_to_16k(in_path)


def transcribe(in_path: str, model_dir: str, threads: int) -> dict:
    if not os.path.exists(in_path):
        return {"ok": False, "error": f"音频文件不存在：{in_path}"}

    model_path, tokens_path = resolve_model_files(model_dir)
    if not model_path or not os.path.exists(tokens_path):
        return {"ok": False, "error": f"未找到离线语音模型文件（{model_dir}）"}

    t0 = time.monotonic()
    samples = load_audio_16k(in_path)
    if len(samples) == 0:
        return {"ok": True, "text": "", "durationMs": 0}

    import sherpa_onnx  # type: ignore

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_path,
        tokens=tokens_path,
        num_threads=max(1, threads),
        use_itn=True,
        language="auto",
    )
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    raw = str(getattr(stream.result, "text", "") or "")
    clean = TAG_RE.sub("", raw).strip()
    elapsed = int(round((time.monotonic() - t0) * 1000))
    return {"ok": True, "text": clean, "durationMs": elapsed}


def main():
    default_model_dir = os.environ.get(
        "SA_STT_MODEL_DIR",
        os.path.expanduser("~/superagent-tools/models/sensevoice-small-int8"),
    )
    parser = argparse.ArgumentParser(description="Offline WeChat Voice STT (SenseVoiceSmall int8)")
    parser.add_argument("--check", action="store_true", help="检查依赖与离线模型是否就绪")
    parser.add_argument("--input", help="待识别音频文件路径")
    parser.add_argument("--model-dir", default=default_model_dir, help="SenseVoice 模型目录")
    parser.add_argument("--threads", type=int, default=2, help="推理线程数")
    args = parser.parse_args()

    try:
        if args.check:
            res = run_check(args.model_dir)
        elif args.input:
            res = transcribe(args.input, args.model_dir, args.threads)
        else:
            res = {"ok": False, "error": "请指定 --input <文件> 或 --check"}
    except Exception as exc:
        res = {"ok": False, "error": str(exc)}

    sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()

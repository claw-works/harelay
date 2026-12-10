import { useEffect, useRef, useState } from "preact/hooks";

/**
 * Full-screen camera view that reports the first QR code it reads, then closes the camera.
 * jsQR is loaded on open so the main bundle doesn't carry it. Needs HTTPS (or localhost) for camera access.
 */
export function QrScanner(props: { onResult: (text: string) => boolean | void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const [hint, setHint] = useState("");

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("这个浏览器不支持打开相机（需要 HTTPS）");
      const [{ default: jsQR }, s] = await Promise.all([
        import("jsqr"),
        navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }),
      ]);
      stream = s;
      if (stopped) return;
      const v = video.current!;
      v.srcObject = s;
      await v.play();
      const tick = () => {
        if (stopped) return;
        if (ctx && v.videoWidth) {
          // scan a downscaled frame: plenty for a phone-screen or terminal QR and much cheaper
          const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
          canvas.width = Math.round(v.videoWidth * scale);
          canvas.height = Math.round(v.videoHeight * scale);
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" });
          if (code?.data) {
            if (props.onResult(code.data) !== false) return;
            setHint("这不是 harelay 的配对二维码，换一个再试");
          }
        }
        timer = setTimeout(tick, 150);
      };
      tick();
    })().catch((e: unknown) => {
      const name = (e as { name?: string })?.name;
      setError(name === "NotAllowedError" ? "没有相机权限。请在浏览器设置里允许使用相机，或改用粘贴链接。"
        : name === "NotFoundError" ? "没有找到相机。" : `无法打开相机：${e instanceof Error ? e.message : String(e)}`);
    });

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div class="qr" role="dialog" aria-modal="true" aria-label="扫描配对二维码">
      <video ref={video} class="qr-video" playsInline muted />
      <div class="qr-frame" aria-hidden="true" />
      <div class="qr-text" aria-live="polite">{error || hint || "对准工作机上 harelay pair 显示的二维码"}</div>
      <button class="qr-close" onClick={props.onClose}>取消</button>
    </div>
  );
}

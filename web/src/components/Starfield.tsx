// Animated temporal.io starfield with parallax drift, twinkle, and shooting stars,
// paired with the perspective grid floor. Honors prefers-reduced-motion.

import { useEffect, useRef } from "react";

interface Star {
  x: number;
  y: number;
  z: number;
  r: number;
  tw: number;
  hue: string;
}

interface ShootingStar {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
}

export function Starfield({ busy = false }: { busy?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loadRef = useRef(busy ? 0.32 : 0.05);

  useEffect(() => {
    loadRef.current = busy ? 0.32 : 0.05;
  }, [busy]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let w = 0;
    let h = 0;
    let field: Star[] = [];
    let shooting: ShootingStar | null = null;
    let last = performance.now();
    let rafId = 0;

    function newStar(anywhere: boolean): Star {
      const depth = Math.random();
      return {
        x: anywhere ? Math.random() * w : w + 2,
        y: Math.random() * h,
        z: depth,
        r: 0.3 + depth * 1.3,
        tw: Math.random() * Math.PI * 2,
        hue: Math.random() < 0.14 ? (Math.random() < 0.5 ? "203,203,249" : "182,100,255") : "248,250,252",
      };
    }

    function drawStatic() {
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      for (const s of field) {
        const a = 0.35 + 0.55 * (0.4 + s.z * 0.6);
        ctx.fillStyle = `rgba(${s.hue},${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function resize() {
      if (!canvas || !ctx) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      field = Array.from({ length: Math.round((w * h) / 2400) }, () => newStar(true));
      if (reducedMotion) drawStatic();
    }

    function frame(now: number) {
      if (!ctx) return;
      const dt = Math.min(64, now - last) / 1000;
      last = now;
      ctx.clearRect(0, 0, w, h);
      const load = loadRef.current;
      const warp = 5 + load * 120;

      for (const s of field) {
        s.tw += dt * (1 + s.z * 2);
        s.x -= warp * (0.15 + s.z) * dt;
        if (s.x < -10) Object.assign(s, newStar(false));
        const a = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(s.tw)) * (0.4 + s.z * 0.6);
        if (load > 0.5 && s.z > 0.75) {
          ctx.fillStyle = `rgba(${s.hue},${(a * 0.55).toFixed(3)})`;
          ctx.fillRect(s.x, s.y - s.r / 2, Math.min(14, (load - 0.45) * 26 * s.z), s.r);
        } else {
          ctx.fillStyle = `rgba(${s.hue},${a.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (!shooting && Math.random() < dt * 0.14) {
        shooting = {
          x: Math.random() * w * 0.9 + w * 0.1,
          y: Math.random() * h * 0.45,
          vx: -620 - Math.random() * 420,
          vy: 210 + Math.random() * 90,
          life: 1,
        };
      }
      if (shooting) {
        const s = shooting;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.life -= dt * 1.15;
        const g = ctx.createLinearGradient(s.x, s.y, s.x - s.vx * 0.14, s.y - s.vy * 0.14);
        g.addColorStop(0, `rgba(248,250,252,${Math.max(0, s.life)})`);
        g.addColorStop(0.45, `rgba(182,100,255,${Math.max(0, s.life * 0.65)})`);
        g.addColorStop(1, "rgba(248,250,252,0)");
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(s.x - s.vx * 0.14, s.y - s.vy * 0.14);
        ctx.stroke();
        if (s.life <= 0) shooting = null;
      }

      rafId = requestAnimationFrame(frame);
    }

    window.addEventListener("resize", resize);
    resize();
    if (!reducedMotion) {
      rafId = requestAnimationFrame(frame);
    }

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
    };
  }, []);

  return (
    <>
      <canvas ref={canvasRef} className="backdrop-canvas" aria-hidden="true" />
      <div className="grid-floor" aria-hidden="true" />
    </>
  );
}

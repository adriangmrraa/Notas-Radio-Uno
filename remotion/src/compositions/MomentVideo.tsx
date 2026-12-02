/**
 * MomentVideo.tsx — Video motion-graphics de un "momento/tema" de transmisión.
 *
 * Metodología house (misma familia que NewsClip/QuoteClip): fondo oscuro,
 * acento de marca, tipografía SpaceGrotesk/Sora, springs, film grain,
 * partículas y barra de progreso. 100% motion — no usa footage: todo el
 * contenido viene de props (hook, citas, excerpt, branding).
 *
 * Timeline (fps del videoConfig):
 *   0–12f    flash de entrada
 *   0–70f    HOOK gigante palabra a palabra (spring)
 *   70–end-60f  hasta 3 quote cards (slide + fade escalonadas)
 *   luego    excerpt en typewriter corto
 *   -50f→end branding + cierre (platformName)
 *
 * Responsive: usa useVideoConfig — las comps MomentVideoV (1080x1920) y
 * MomentVideoH (1920x1080) comparten este componente.
 */

import React, { useMemo } from "react";
import {
  AbsoluteFill,
  interpolate,
  useCurrentFrame,
  useVideoConfig,
  spring,
  Easing,
} from "remotion";
import { loadFont as loadSpace } from "@remotion/google-fonts/SpaceGrotesk";
import { loadFont as loadSora } from "@remotion/google-fonts/Sora";
import { Scene } from "../components/Scene";
import { ProgressBar } from "../components/ProgressBar";

const { fontFamily: space } = loadSpace();
const { fontFamily: sora } = loadSora();

export interface MomentQuote {
  text: string;
  speaker?: string;
  role?: string;
}

export interface MomentVideoProps {
  title: string;
  hookText: string;
  quotes?: MomentQuote[];
  excerpt?: string;
  kicker?: string;
  programName: string;
  platformName: string;
  accentColor?: string;
  durationInSeconds: number;
}

const DEFAULT_PROPS: MomentVideoProps = {
  title: "Tema del día",
  hookText: "ESTO LO CAMBIÓ TODO",
  quotes: [],
  excerpt: "",
  kicker: "MOMENTO DESTACADO",
  programName: "Programa",
  platformName: "PeriodistApp",
  accentColor: "#00E5FF",
  durationInSeconds: 15,
};

const C = {
  void: "#050505",
  w: "#FFFFFF",
  w80: "rgba(255,255,255,0.80)",
  w60: "rgba(255,255,255,0.60)",
  w40: "rgba(255,255,255,0.40)",
  w20: "rgba(255,255,255,0.20)",
  w15: "rgba(255,255,255,0.15)",
  w08: "rgba(255,255,255,0.08)",
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const ramp = (f: number, r: [number, number]) =>
  interpolate(f, r, [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });

const Grain: React.FC<{ frame: number }> = ({ frame }) => (
  <div
    style={{
      position: "absolute",
      inset: 0,
      zIndex: 40,
      pointerEvents: "none",
      opacity: 0.03,
      backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.75' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='300' height='300' filter='url(%23n)'/%3E%3C/svg%3E")`,
      backgroundPosition: `${(frame * 17) % 200}px ${(frame * 37) % 200}px`,
    }}
  />
);

const Particles: React.FC<{ frame: number; accent: string }> = ({ frame, accent }) => {
  const pts = useMemo(
    () =>
      Array.from({ length: 26 }, (_, i) => ({
        x: ((i * 137.5) % 100) / 100,
        y: ((i * 61.8) % 100) / 100,
        s: 1 + ((i * 7) % 3),
        v: 0.15 + ((i * 13) % 10) / 40,
      })),
    [],
  );
  return (
    <div style={{ position: "absolute", inset: 0, zIndex: 1, overflow: "hidden" }}>
      {pts.map((p, i) => {
        const y = ((p.y - frame * p.v * 0.001) % 1 + 1) % 1;
        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: `${p.x * 100}%`,
              top: `${y * 100}%`,
              width: p.s,
              height: p.s,
              borderRadius: "50%",
              background: accent,
              opacity: 0.25 * ramp(frame, [0, 40]),
            }}
          />
        );
      })}
    </div>
  );
};

const Kicker: React.FC<{ text: string; accent: string; frame: number }> = ({
  text,
  accent,
  frame,
}) => {
  const o = ramp(frame, [4, 22]);
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 14,
        opacity: o,
        transform: `translateY(${(1 - o) * 16}px)`,
      }}
    >
      <div style={{ width: 42, height: 3, background: accent }} />
      <span
        style={{
          fontFamily: space,
          fontSize: 26,
          fontWeight: 700,
          letterSpacing: 6,
          color: accent,
          textTransform: "uppercase",
        }}
      >
        {text}
      </span>
    </div>
  );
};

const HookWords: React.FC<{ text: string; accent: string; frame: number; fps: number; vertical: boolean }> = ({
  text,
  accent,
  frame,
  fps,
  vertical,
}) => {
  const words = text.split(" ").filter(Boolean);
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "center",
        gap: vertical ? "0.28em" : "0.24em",
        maxWidth: "92%",
      }}
    >
      {words.map((w, i) => {
        const start = 8 + i * 4;
        const p = spring({ frame: frame - start, fps, config: { damping: 14, stiffness: 120 } });
        const o = ramp(frame, [start, start + 8]);
        return (
          <span
            key={i}
            style={{
              fontFamily: space,
              fontWeight: 800,
              fontSize: vertical ? 88 : 72,
              lineHeight: 1.02,
              color: C.w,
              opacity: o,
              transform: `translateY(${(1 - p) * 60}px) scale(${0.85 + p * 0.15})`,
              textShadow: `0 0 40px ${accent}33`,
            }}
          >
            {w}
          </span>
        );
      })}
    </div>
  );
};

const QuoteCard: React.FC<{
  quote: MomentQuote;
  accent: string;
  frame: number;
  fps: number;
  from: number;
  vertical: boolean;
}> = ({ quote, accent, frame, fps, from, vertical }) => {
  const p = spring({ frame: frame - from, fps, config: { damping: 16, stiffness: 90 } });
  const o = ramp(frame, [from, from + 10]);
  if (o <= 0) return null;
  return (
    <div
      style={{
        width: "86%",
        padding: vertical ? "44px 40px" : "36px 44px",
        background: "rgba(10,10,14,0.82)",
        border: `1px solid ${accent}44`,
        borderLeft: `6px solid ${accent}`,
        borderRadius: 18,
        backdropFilter: "blur(8px)",
        opacity: o,
        transform: `translateX(${(1 - p) * (vertical ? -80 : -60)}px)`,
        boxShadow: `0 24px 80px rgba(0,0,0,0.5), 0 0 0 1px ${accent}11`,
      }}
    >
      <div
        style={{
          fontFamily: sora,
          fontSize: vertical ? 34 : 30,
          lineHeight: 1.35,
          color: C.w,
          fontStyle: "italic",
        }}
      >
        “{quote.text}”
      </div>
      {quote.speaker ? (
        <div
          style={{
            marginTop: 18,
            fontFamily: space,
            fontSize: 24,
            fontWeight: 700,
            letterSpacing: 2,
            color: accent,
            textTransform: "uppercase",
          }}
        >
          {quote.speaker}
          {quote.role ? (
            <span style={{ color: C.w40, fontWeight: 500 }}> · {quote.role}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

const Excerpt: React.FC<{ text: string; accent: string; frame: number; from: number }> = ({
  text,
  accent,
  frame,
  from,
}) => {
  const rel = Math.max(0, frame - from);
  const chars = Math.floor(rel * 1.6);
  const shown = text.slice(0, chars);
  const done = chars >= text.length;
  const o = ramp(frame, [from - 6, from + 4]);
  return (
    <div style={{ width: "84%", opacity: o, textAlign: "center" }}>
      <div
        style={{
          fontFamily: sora,
          fontSize: 30,
          lineHeight: 1.5,
          color: C.w60,
          display: "-webkit-box",
          WebkitLineClamp: 4,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
        }}
      >
        {shown}
        {!done ? <span style={{ color: accent }}>▍</span> : null}
      </div>
    </div>
  );
};

const Outro: React.FC<{ platform: string; program: string; accent: string; frame: number; fps: number }> = ({
  platform,
  program,
  accent,
  frame,
  fps,
}) => {
  const { durationInFrames } = useVideoConfig();
  const from = durationInFrames - 60;
  const p = spring({ frame: frame - from, fps, config: { damping: 14, stiffness: 110 } });
  if (frame < from) return null;
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 30,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 14,
        background: `radial-gradient(circle at center, ${accent}14 0%, ${C.void} 70%)`,
        opacity: clamp01((frame - from) / 14),
      }}
    >
      <div
        style={{
          width: 8 + p * 30,
          height: 8 + p * 30,
          borderRadius: "50%",
          background: accent,
          boxShadow: `0 0 ${30 + p * 60}px ${accent}`,
        }}
      />
      <div
        style={{
          fontFamily: space,
          fontSize: 44,
          fontWeight: 800,
          color: C.w,
          letterSpacing: 2,
          transform: `scale(${0.8 + p * 0.2})`,
        }}
      >
        {platform}
      </div>
      <div style={{ fontFamily: sora, fontSize: 26, color: C.w40 }}>{program}</div>
    </div>
  );
};

export const MomentVideo: React.FC<MomentVideoProps> = (rawProps) => {
  const props = { ...DEFAULT_PROPS, ...rawProps };
  const frame = useCurrentFrame();
  const { fps, width, height, durationInFrames } = useVideoConfig();
  const vertical = height > width;
  const accent = props.accentColor || "#00E5FF";

  const quotes = (props.quotes ?? []).slice(0, 3);
  const quoteFrom = (i: number) => 80 + i * 55;
  const excerptFrom = quotes.length
    ? quoteFrom(quotes.length - 1) + 70
    : 150;

  // Flash de entrada
  const flash = ramp(frame, [0, 4]) * (1 - ramp(frame, [6, 14]));

  return (
    <AbsoluteFill style={{ background: C.void }}>
      {/* glow radial de acento */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `radial-gradient(ellipse at 50% 30%, ${accent}12 0%, transparent 60%)`,
        }}
      />
      <Particles frame={frame} accent={accent} />

      <Scene from={0} durationInFrames={durationInFrames} style={{ padding: vertical ? "120px 60px" : "80px 120px" }}>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: vertical ? 44 : 36,
            width: "100%",
          }}
        >
          <Kicker text={props.kicker || "Momento destacado"} accent={accent} frame={frame} />
          {frame < 90 ? (
            <HookWords
              text={props.hookText || props.title}
              accent={accent}
              frame={frame}
              fps={fps}
              vertical={vertical}
            />
          ) : null}
          {quotes.map((q, i) => (
            <QuoteCard
              key={i}
              quote={q}
              accent={accent}
              frame={frame}
              fps={fps}
              from={quoteFrom(i)}
              vertical={vertical}
            />
          ))}
          {props.excerpt ? (
            <Excerpt text={props.excerpt} accent={accent} frame={frame} from={excerptFrom} />
          ) : null}
        </div>
      </Scene>

      <ProgressBar color={accent} />
      <Grain frame={frame} />
      <Outro
        platform={props.platformName}
        program={props.programName}
        accent={accent}
        frame={frame}
        fps={fps}
      />
      {flash > 0 ? (
        <AbsoluteFill style={{ background: "#fff", opacity: flash * 0.85, zIndex: 50 }} />
      ) : null}
    </AbsoluteFill>
  );
};

export { DEFAULT_PROPS as MOMENT_VIDEO_DEFAULT_PROPS };

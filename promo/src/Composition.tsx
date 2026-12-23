import React from "react";
import {
  AbsoluteFill,
  Composition,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
  getInputProps,
} from "remotion";

// ── Brand tokens — общие для всех станций, см. tokens.ts ───────────
import { BG, SURFACE, TEXT, TEXT_SECONDARY, CINNABAR, RULE, SERIF, SANS, MONO } from "./tokens";

const FPS = 30;
const HOOK_DUR = 4 * FPS;
const THOUGHT_DUR = 4 * FPS;
const OUTRO_DUR = 4 * FPS;

// ── Props schema: любой piece кормит станцию этим объектом ──────────
export type Thought = { text: string; accent?: string };
export type PromoProps = {
  hookLine1: string;
  hookLine2: string;
  thoughts: Thought[]; // ровно 3 для 20-сек ролика
  outroTitle: string;
  outroSubtitle: string;
  outroUrl: string;
};

// Дефолт = пилот «Второй мозг» (fallback, если props не переданы)
export const DEFAULT_PROMO: PromoProps = {
  hookLine1: "У тебя сотни заметок —",
  hookLine2: "и ты не помнишь и десятой части.",
  thoughts: [
    { text: "Знание лежит мёртвым грузом" },
    { text: "Граф знаний связывает заметки", accent: "и отвечает на вопросы по ним" },
    { text: "Разговор с собственным архивом", accent: "который помнит то, что забыл ты" },
  ],
  outroTitle: "Второй мозг",
  outroSubtitle: "я спрашиваю свой архив как собеседника",
  outroUrl: "example.com/second-brain",
};

const durFor = (t: PromoProps) => HOOK_DUR + t.thoughts.length * THOUGHT_DUR + OUTRO_DUR;

// ── Helpers ─────────────────────────────────────────────────────────
const useEnter = (delay = 0) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: frame - delay, fps, config: { damping: 200, stiffness: 80, mass: 0.8 } });
};
const useSceneFade = (sceneDur: number, fadeOut = 12) => {
  const frame = useCurrentFrame();
  return interpolate(frame, [sceneDur - fadeOut, sceneDur], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
};
const Frame: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ backgroundColor: BG, justifyContent: "center", padding: "0 100px" }}>
    {children}
  </AbsoluteFill>
);

// ── Scenes ──────────────────────────────────────────────────────────
const Hook: React.FC<{ l1: string; l2: string }> = ({ l1, l2 }) => {
  const p1 = useEnter(0);
  const p2 = useEnter(18);
  const out = useSceneFade(HOOK_DUR);
  return (
    <Frame>
      <div style={{ opacity: out }}>
        <div style={{ opacity: p1, transform: `translateY(${interpolate(p1, [0, 1], [40, 0])}px)`, fontFamily: SERIF, fontSize: 92, lineHeight: 1.15, color: TEXT, fontWeight: 700 }}>
          {l1}
        </div>
        <div style={{ opacity: p2, transform: `translateY(${interpolate(p2, [0, 1], [40, 0])}px)`, fontFamily: SERIF, fontSize: 92, lineHeight: 1.15, color: CINNABAR, fontWeight: 700, marginTop: 24 }}>
          {l2}
        </div>
      </div>
    </Frame>
  );
};

const ThoughtScene: React.FC<{ index: number; text: string; accent?: string }> = ({ index, text, accent }) => {
  const pNum = useEnter(0);
  const pText = useEnter(10);
  const pRule = useEnter(20);
  const out = useSceneFade(THOUGHT_DUR);
  return (
    <Frame>
      <div style={{ opacity: out }}>
        <div style={{ opacity: pNum, fontFamily: MONO, fontSize: 44, color: CINNABAR, letterSpacing: 6, marginBottom: 36 }}>
          {String(index).padStart(2, "0")}
        </div>
        <div style={{ opacity: pText, transform: `translateX(${interpolate(pText, [0, 1], [-50, 0])}px)`, fontFamily: SERIF, fontSize: 84, lineHeight: 1.2, color: TEXT, fontWeight: 700 }}>
          {text}
        </div>
        {accent ? (
          <div style={{ opacity: pRule, transform: `translateX(${interpolate(pRule, [0, 1], [-30, 0])}px)`, fontFamily: SANS, fontSize: 44, color: TEXT_SECONDARY, marginTop: 40 }}>
            {accent}
          </div>
        ) : null}
        <div style={{ width: interpolate(pRule, [0, 1], [0, 320]), height: 6, backgroundColor: CINNABAR, marginTop: 56, borderRadius: 3 }} />
      </div>
    </Frame>
  );
};

const Outro: React.FC<{ title: string; subtitle: string; url: string }> = ({ title, subtitle, url }) => {
  const p1 = useEnter(0);
  const p2 = useEnter(15);
  return (
    <Frame>
      <div style={{ textAlign: "center" }}>
        <div style={{ opacity: p1, transform: `translateY(${interpolate(p1, [0, 1], [30, 0])}px)`, fontFamily: SERIF, fontSize: 76, lineHeight: 1.2, color: TEXT, fontWeight: 700 }}>
          {title}
        </div>
        <div style={{ opacity: p1, fontFamily: SANS, fontSize: 40, color: TEXT_SECONDARY, marginTop: 20 }}>
          {subtitle}
        </div>
        <div style={{ opacity: p2, transform: `scale(${interpolate(p2, [0, 1], [0.94, 1])})`, display: "inline-block", marginTop: 80, padding: "34px 56px", backgroundColor: SURFACE, border: `2px solid ${RULE}`, borderRadius: 16, fontFamily: MONO, fontSize: 46, color: CINNABAR }}>
          {url}
        </div>
      </div>
    </Frame>
  );
};

// ── Main ────────────────────────────────────────────────────────────
export const PromoVideo: React.FC<PromoProps> = (props) => {
  const t = props.thoughts?.length ? props : DEFAULT_PROMO;
  return (
    <AbsoluteFill style={{ backgroundColor: BG }}>
      <Sequence durationInFrames={HOOK_DUR}>
        <Hook l1={t.hookLine1} l2={t.hookLine2} />
      </Sequence>
      {t.thoughts.map((th, i) => (
        <Sequence key={i} from={HOOK_DUR + i * THOUGHT_DUR} durationInFrames={THOUGHT_DUR}>
          <ThoughtScene index={i + 1} text={th.text} accent={th.accent} />
        </Sequence>
      ))}
      <Sequence from={HOOK_DUR + t.thoughts.length * THOUGHT_DUR} durationInFrames={OUTRO_DUR}>
        <Outro title={t.outroTitle} subtitle={t.outroSubtitle} url={t.outroUrl} />
      </Sequence>
    </AbsoluteFill>
  );
};

export const MyComposition = () => {
  // props из --props (CLI) через getInputProps; иначе дефолт-пилот
  const input = getInputProps() as Partial<PromoProps>;
  const props: PromoProps = { ...DEFAULT_PROMO, ...input };
  return (
    <Composition
      id="Promo"
      component={PromoVideo}
      durationInFrames={durFor(props)}
      fps={FPS}
      width={1080}
      height={1920}
      defaultProps={props}
    />
  );
};

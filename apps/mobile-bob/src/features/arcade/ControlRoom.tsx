import { useEffect } from "react";
import { Image, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { ImageSourcePropType } from "react-native";
import Animated, { cancelAnimation, FadeInDown, Keyframe, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { activeWorkStatus, beatLine, beatTone, LIVE_BEAT_MS } from "@bob/arcade";
import type { ControlRoomFeed, Hud } from "@bob/arcade";

import { TONE_COLOR } from "./arcade-model";

const art = {
  base: require("@bob/arcade/art/work.png"),
  agent: require("@bob/arcade/art/terminal-light.png"),
  ci: require("@bob/arcade/art/rack-light.png"),
  good: require("@bob/arcade/art/rack-pass.png"),
  bad: require("@bob/arcade/art/rack-fail.png"),
  shipment: require("@bob/arcade/art/dispatch-light.png"),
};

const terminal = new Keyframe({
  0: { opacity: 0.15 },
  18: { opacity: 1 },
  42: { opacity: 0.45 },
  62: { opacity: 1 },
  100: { opacity: 0 },
}).duration(880);
const checks = new Keyframe({
  0: { opacity: 0 },
  24: { opacity: 1 },
  74: { opacity: 1 },
  100: { opacity: 0 },
}).duration(1240);
const dispatch = new Keyframe({
  0: { opacity: 0, transform: [{ translateX: -3 }] },
  20: { opacity: 1 },
  100: { opacity: 0, transform: [{ translateX: 4 }] },
}).duration(1040);
const eventEntrance = FadeInDown.duration(220);

function ActiveLight({ source, reduced }: { source: ImageSourcePropType; reduced: boolean }) {
  const opacity = useSharedValue(0.5);
  useEffect(() => {
    if (reduced) {
      opacity.value = 0.8;
      return undefined;
    }
    opacity.value = 0.5;
    opacity.value = withRepeat(withTiming(1, { duration: 950 }), -1, true);
    return () => cancelAnimation(opacity);
  }, [opacity, reduced]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.Image source={source} style={[s.plate, animated]} resizeMode="stretch" fadeDuration={0} />;
}

export function ControlRoom({
  feed,
  counts,
  status,
  live,
  reduced,
  compact,
}: {
  feed: ControlRoomFeed;
  counts: Hud;
  status: string;
  live: boolean;
  reduced: boolean;
  compact: boolean;
}) {
  const { headline, detail } = activeWorkStatus(counts);
  const tone = feed.ci && beatTone(feed.ci);
  const glow = live ? "#9bdbb9" : "#f4bf72";
  return (
    <View style={[s.cabinet, compact && s.compact]} testID="arcade-control-room">
      <View style={s.copy}>
        <View style={s.connection}>
          <View style={[s.led, { backgroundColor: glow }]} />
          <Text style={[s.label, { color: glow }]}>{status}</Text>
        </View>
        {live && (
          <>
            <Text accessibilityRole="header" adjustsFontSizeToFit minimumFontScale={0.72} numberOfLines={2} style={[s.title, compact && s.smallTitle]}>
              {headline}
            </Text>
            {detail ? <Text style={s.detail}>{detail}</Text> : null}
          </>
        )}
      </View>
      <View
        style={[s.art, compact && s.smallArt]}
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Image source={art.base} style={s.plate} resizeMode="stretch" fadeDuration={0} />
        {live && counts.agents > 0 && <ActiveLight source={art.agent} reduced={reduced} />}
        {live && counts.pendingChecks > 0 && <ActiveLight source={art.ci} reduced={reduced} />}
        {live && counts.deploying > 0 && <ActiveLight source={art.shipment} reduced={reduced} />}
        {live && !reduced && feed.agent && (
          <Animated.Image
            key={feed.agent.id}
            source={art.agent}
            style={s.plate}
            resizeMode="stretch"
            entering={terminal}
          />
        )}
        {live && !reduced && feed.ci && (
          <Animated.Image
            key={feed.ci.id}
            source={tone === "bad" ? art.bad : tone === "good" ? art.good : art.ci}
            style={s.plate}
            resizeMode="stretch"
            entering={checks}
          />
        )}
        {live && !reduced && feed.shipment && (
          <Animated.Image
            key={feed.shipment.id}
            source={art.shipment}
            style={s.plate}
            resizeMode="stretch"
            entering={dispatch}
          />
        )}
      </View>
    </View>
  );
}

export function ActivityStrip({
  events,
  now,
  compact,
  animate,
  canOpen,
  onOpen,
}: {
  events: ControlRoomFeed["events"];
  now: number;
  compact: boolean;
  animate: boolean;
  canOpen: (itemId: string) => boolean;
  onOpen: (itemId: string) => void;
}) {
  if (!events.length) return null;
  return (
    <View style={s.activity} testID="arcade-ticker">
      {!compact && <Text accessibilityRole="header" style={s.activityTitle}>Recent activity</Text>}
      {events.slice(0, compact ? 1 : 3).map((event) => {
        const itemId = event.subject.itemId;
        const line = beatLine(event);
        const age = now - event.receivedAt;
        const content = (
          <>
            <View style={[s.eventLight, { backgroundColor: TONE_COLOR[beatTone(event)] }]} />
            <Text style={s.event} numberOfLines={compact ? 1 : 2}>{line}</Text>
          </>
        );
        return (
          <Animated.View
            key={event.id}
            entering={animate && age >= 0 && age < LIVE_BEAT_MS ? eventEntrance : undefined}
          >
            {itemId && canOpen(itemId) ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={line}
                accessibilityHint="Opens details"
                onPress={() => onOpen(itemId)}
                style={({ pressed }) => [s.eventRow, pressed && s.eventPressed]}
                testID={`arcade-activity-${itemId}`}
              >
                {content}
                <Text style={s.chevron} accessibilityElementsHidden>›</Text>
              </Pressable>
            ) : (
              <View style={s.eventRow}>{content}</View>
            )}
          </Animated.View>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  cabinet: {
    backgroundColor: "#192729",
    borderBottomWidth: 2,
    borderColor: "#826641",
    paddingLeft: 18,
    paddingRight: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    overflow: "hidden",
    minHeight: 104,
  },
  compact: { minHeight: 64 },
  copy: { flex: 1, minWidth: 0, paddingVertical: 10, gap: 3 },
  connection: { flexDirection: "row", alignItems: "center", gap: 7 },
  led: { width: 7, height: 7, borderRadius: 2 },
  label: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontWeight: "700",
    fontSize: 10,
    letterSpacing: 1.3,
    textTransform: "uppercase",
  },
  title: { color: "#fff2d5", fontSize: 28, fontWeight: "900", letterSpacing: -1, lineHeight: 34 },
  detail: { fontSize: 13, lineHeight: 17, color: "#c8d5cf" },
  smallTitle: { fontSize: 21, lineHeight: 26, letterSpacing: -0.5 },
  activity: {
    backgroundColor: "#111b21",
    paddingHorizontal: 14,
    borderBottomWidth: 1,
    borderColor: "#374954",
  },
  activityTitle: { color: "#e8dbc1", paddingTop: 8, fontSize: 13, fontWeight: "700" },
  eventRow: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 9 },
  eventPressed: { opacity: 0.65 },
  eventLight: { width: 4, height: 14, borderRadius: 2 },
  event: { flex: 1, color: "#c8d5cf", fontSize: 13, lineHeight: 17, paddingVertical: 5 },
  chevron: { color: "#b9d1c1", fontSize: 20 },
  art: { width: "39%", maxWidth: 217, aspectRatio: 480 / 296 },
  smallArt: { width: 106 },
  plate: { position: "absolute", width: "100%", height: "100%", left: 0, top: 0 },
});

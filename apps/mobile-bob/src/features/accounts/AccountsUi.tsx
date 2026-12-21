import { Pressable, Switch, Text, View } from "react-native";
import type { AccountTone, MeterTone, MeterView, SparkBar } from "@bob/ws/accounts";

import { colors } from "~/lib/colors";

import { PHONE_RANGE_LABELS, PHONE_RANGES } from "./quota-chart-model";
import type { PhoneRange, QuotaChart } from "./quota-chart-model";

/**
 * Small pieces the provider screens share. Colours are inline values from
 * ~/lib/colors: bar widths and heights are data, and NativeWind's preview
 * does not resolve CSS variables for every property.
 */

export const METER_COLOR: Record<MeterTone, string> = { ok: colors.primary, mid: colors.warning, hi: colors.danger };

export const ACCOUNT_TONE_COLOR: Record<AccountTone, string> = {
  ready: colors.success,
  cooling: colors.warning,
  error: colors.danger,
  disabled: colors.muted,
  stale: colors.muted2,
};

export const LINE_TONE_COLOR = { ok: colors.success, warn: colors.warning, bad: colors.danger, info: colors.secondaryForeground } as const;

export function Section({ title, aside, children, testID }: { title: string; aside?: string; children: React.ReactNode; testID?: string }) {
  return (
    <View className="border-border bg-card mb-4 rounded-2xl border p-4" testID={testID}>
      <View className="mb-2 flex-row flex-wrap items-baseline justify-between gap-2">
        <Text className="text-foreground text-base font-semibold">{title}</Text>
        {aside ? <Text className="text-muted text-xs">{aside}</Text> : null}
      </View>
      {children}
    </View>
  );
}

export function Muted({ children }: { children: React.ReactNode }) {
  return <Text className="text-muted text-xs leading-5">{children}</Text>;
}

export function Dot({ color, size = 10 }: { color: string; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

export function Bar({ pct, color, height = 6 }: { pct: number; color: string; height?: number }) {
  return (
    <View className="overflow-hidden rounded-full" style={{ height, backgroundColor: colors.secondary }}>
      <View style={{ width: `${Math.max(0, Math.min(100, pct))}%`, height, backgroundColor: color }} />
    </View>
  );
}

export function MeterRow({ meter }: { meter: MeterView }) {
  return (
    <View className="mt-2" accessible accessibilityLabel={`${meter.label}: ${meter.valueLabel}`}>
      <View className="mb-1 flex-row items-baseline justify-between gap-2">
        <Text className="text-foreground text-xs font-medium">{meter.label}</Text>
        <Text className="text-xs" style={{ color: meter.stale ? colors.muted : colors.secondaryForeground }}>
          {meter.valueLabel}
          {meter.stale ? " · stale" : ""}
        </Text>
      </View>
      <Bar pct={meter.usedPct} color={METER_COLOR[meter.tone]} />
    </View>
  );
}

/** Requests per step, oldest first (the account cards' spark). */
export function SparkBars({ bars, height = 28 }: { bars: readonly SparkBar[]; height?: number }) {
  return (
    <View className="flex-row items-end gap-px" style={{ height }} accessibilityLabel="Requests over the range">
      {bars.map((bar) => (
        <View
          key={bar.key}
          style={{ flex: 1, height: Math.max(1, (bar.heightPct / 100) * height), backgroundColor: bar.failed > 0 ? colors.warning : colors.primary, opacity: bar.requests > 0 ? 0.85 : 0.2 }}
        />
      ))}
    </View>
  );
}

/** A quota window's bars: the highest reading per step; an empty step draws nothing. */
export function QuotaBars({ chart, height = 40 }: { chart: QuotaChart; height?: number }) {
  return (
    <View>
      <View className="mb-1 flex-row items-baseline justify-between">
        <Text className="text-muted text-[11px] font-semibold uppercase">{chart.title}</Text>
        <Text className="text-muted text-[11px]">{chart.caption}</Text>
      </View>
      <View
        className="flex-row items-end gap-px rounded"
        style={{ height, borderBottomWidth: 1, borderBottomColor: colors.border }}
        accessible
        accessibilityLabel={`${chart.title}: ${chart.caption}`}
      >
        {chart.bars.map((bar) => (
          <View key={bar.key} style={{ flex: 1, height: bar.pct === null ? 0 : Math.max(1, (bar.pct / 100) * height), backgroundColor: bar.tone ? METER_COLOR[bar.tone] : "transparent" }} />
        ))}
      </View>
    </View>
  );
}

export function RangeToggle({ value, onChange }: { value: PhoneRange; onChange: (range: PhoneRange) => void }) {
  return (
    <View className="border-border flex-row overflow-hidden rounded-md border" accessibilityRole="tablist">
      {PHONE_RANGES.map((range) => {
        const active = range === value;
        return (
          <Pressable
            key={range}
            onPress={() => onChange(range)}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            className="px-3 py-1 active:opacity-70"
            style={{ backgroundColor: active ? colors.secondary : "transparent" }}
            testID={`range-${range}`}
          >
            <Text className="text-xs font-semibold" style={{ color: active ? colors.foreground : colors.muted }}>
              {PHONE_RANGE_LABELS[range]}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Notice({ notice }: { notice: { ok: boolean; text: string } | null }) {
  if (!notice) return null;
  return (
    <Text className="mt-2 text-xs leading-4" style={{ color: notice.ok ? colors.success : colors.danger }}>
      {notice.text}
    </Text>
  );
}

export function SwitchRow({
  label,
  value,
  note,
  disabled,
  onChange,
  testID,
}: {
  label: string;
  value: boolean;
  note?: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  testID?: string;
}) {
  return (
    <View className="border-border flex-row items-center gap-3 border-t py-2.5">
      <View className="flex-1">
        <Text className="text-foreground text-sm">{label}</Text>
        {note ? <Text className="text-muted mt-0.5 text-[11px] leading-4">{note}</Text> : null}
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ true: colors.primary, false: colors.secondary }}
        testID={testID}
      />
    </View>
  );
}

export function SmallButton({ label, onPress, disabled, tone = "default", testID }: { label: string; onPress: () => void; disabled?: boolean; tone?: "default" | "primary" | "danger"; testID?: string }) {
  const color = tone === "primary" ? colors.accent : tone === "danger" ? colors.danger : colors.foreground;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      className="rounded-md border px-3 py-1.5 active:opacity-70"
      style={{ borderColor: tone === "default" ? colors.border : color, opacity: disabled ? 0.5 : 1 }}
      testID={testID}
    >
      <Text className="text-xs font-semibold" style={{ color }}>
        {label}
      </Text>
    </Pressable>
  );
}

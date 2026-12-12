import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AppState,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  Text,
  TextInput,
  View,
} from "react-native";
import { router } from "expo-router";
import * as Crypto from "expo-crypto";
import { DocumentLibrary, libraryControls, type LibraryAction } from "@gmacko/bob-client/documents";
import { getWorkItemHref } from "~/features/planning/navigation";
import { MarkdownViewer } from "~/components/markdown/MarkdownViewer";
import { colors } from "~/lib/colors";
import { rpc } from "~/utils/api";

export function MobilePlanningDocuments({
  workspaceId,
  projectId,
  close,
  onOpenWorkItem,
}: {
  workspaceId: string;
  projectId?: string;
  close: () => void;
  onOpenWorkItem?: (id: string) => void;
}) {
  const [model] = useState(
    () =>
      new DocumentLibrary(
        workspaceId,
        (input) => rpc("planning.documents").call(input),
        () => Crypto.randomUUID(),
        (id) =>
          onOpenWorkItem ? onOpenWorkItem(id) : router.push(getWorkItemHref(id, workspaceId)),
      ),
  );
  useSyncExternalStore(model.subscribe, model.snapshot, model.snapshot);
  const scroll = useRef<ScrollViewInstance>(null);
  useEffect(() => {
    void model.start(projectId);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void model.refresh();
    });
    return () => sub.remove();
  }, [model, projectId]);
  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [model.panel, model.detail?.revisionId, model.error]);
  const buttons = (actions: LibraryAction[]) => (
    <View className="flex-row flex-wrap gap-2">
      {actions.map((a) => (
        <Pressable
          key={a.label}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          disabled={model.busy}
          onPress={a.run}
          className="min-h-11 max-w-full justify-center rounded-lg px-3 py-2 active:opacity-70"
          style={{
            backgroundColor: a.primary ? colors.primary : colors.secondary,
            opacity: model.busy ? 0.55 : 1,
          }}
        >
          <Text
            className="text-sm font-semibold"
            style={{ color: a.primary ? colors.primaryForeground : colors.foreground }}
          >
            {a.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
  return (
    <ScrollView
      ref={scroll}
      className="flex-1"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 20, paddingBottom: 72, gap: 16 }}
    >
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: colors.primary }}
        >
          KanBanger {model.busy ? " · Syncing…" : ""}
        </Text>
        {model.panel === "library" &&
          buttons([{ label: projectId ? "Back to project" : "Back to sessions", run: close }])}
      </View>
      {model.error ? (
        <Text accessibilityRole="alert" style={{ color: colors.danger }}>
          {model.error}
        </Text>
      ) : null}
      {libraryControls(model).map((c, index) => {
        const key = model.panel + "-" + index;
        switch (c.type) {
          case "text":
            if (
              c.style === "content" &&
              model.panel === "detail" &&
              model.detail?.content.mediaType === "text/markdown"
            )
              return (
                <MarkdownViewer
                  key={key}
                  source={c.text}
                  onSelectBlock={
                    model.detail.document.canEdit
                      ? (block) => {
                          model.quote = block.text.slice(0, 4096);
                          void model.browse("comments");
                        }
                      : undefined
                  }
                />
              );
            return (
              <Text
                key={key}
                selectable
                accessibilityRole={c.style === "title" ? "header" : undefined}
                className={
                  c.style === "title"
                    ? "text-2xl font-semibold"
                    : c.style === "content"
                      ? "rounded-xl bg-card p-4 text-base leading-6"
                      : "text-sm leading-5"
                }
                style={{
                  color: c.style === "note" ? colors.secondaryForeground : colors.foreground,
                }}
              >
                {c.text}
              </Text>
            );
          case "actions":
            return <View key={key}>{buttons(c.actions)}</View>;
          case "select":
            return (
              <View key={key} className="gap-2">
                <Text className="text-sm font-semibold text-foreground">{c.label}</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={{ gap: 8 }}
                >
                  {c.choices.map((o) => (
                    <Pressable
                      key={o.id}
                      disabled={model.busy}
                      accessibilityRole="button"
                      accessibilityState={{ selected: c.value === o.id }}
                      onPress={() => c.change(o.id)}
                      className="min-h-11 justify-center rounded-full border px-4 active:opacity-75"
                      style={{
                        borderColor: o.id === c.value ? colors.primary : colors.border,
                        backgroundColor: colors.card,
                      }}
                    >
                      <Text
                        style={{ color: o.id === c.value ? colors.primary : colors.foreground }}
                      >
                        {o.name}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            );
          case "field":
            return (
              <View key={key} className="gap-2">
                <Text className="text-sm font-semibold text-foreground">{c.label}</Text>
                <TextInput
                  editable={!model.busy}
                  accessibilityLabel={c.label}
                  placeholder={c.placeholder}
                  placeholderTextColor={colors.muted}
                  value={c.value}
                  maxLength={c.limit}
                  multiline={c.lines > 1}
                  textAlignVertical={c.lines > 1 ? "top" : "center"}
                  onChangeText={c.change}
                  className="rounded-lg border p-3 text-base"
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    minHeight: c.lines * 22 + 24,
                  }}
                />
              </View>
            );
          case "card":
            return (
              <View
                key={key}
                className="gap-2 rounded-xl border p-4"
                style={{ backgroundColor: colors.card, borderColor: colors.border }}
              >
                <Text selectable className="text-base font-semibold text-foreground">
                  {c.title}
                </Text>
                {c.meta ? (
                  <Text
                    selectable
                    className="text-xs"
                    style={{ color: colors.secondaryForeground }}
                  >
                    {c.meta}
                  </Text>
                ) : null}
                {c.body ? (
                  <Text selectable className="text-base leading-6 text-foreground">
                    {c.body}
                  </Text>
                ) : null}
                {c.actions.length ? buttons(c.actions) : null}
              </View>
            );
        }
      })}
    </ScrollView>
  );
}

export function PlanningDocumentsButton({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className="mt-4 flex-row items-center justify-between rounded-xl border p-4 active:opacity-75"
      style={{ borderColor: colors.border, backgroundColor: colors.card }}
    >
      <View className="flex-1 gap-1">
        <Text className="text-base font-semibold text-foreground">Ideas, SHIPs &amp; PRDs</Text>
        <Text className="text-sm" style={{ color: colors.secondaryForeground }}>
          KanBanger planning documents
        </Text>
      </View>
      <Text style={{ color: colors.primary }} className="text-xl">
        →
      </Text>
    </Pressable>
  );
}

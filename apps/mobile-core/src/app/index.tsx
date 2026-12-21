import { useCallback, useEffect, useState } from "react";
import { AppState, Linking, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { ThreadWorkspace } from "~/features/threads/ThreadWorkspace";
import { usePushNotifications } from "~/hooks/use-push-notifications";
import { colors } from "~/lib/colors";

function Alerts() {
  const { status, retry } = usePushNotifications();
  const [alerts, setAlerts] = useState<Notifications.Notification[]>([]);
  const refresh = useCallback(async () => {
    const items = await Notifications.getPresentedNotificationsAsync();
    setAlerts(items.sort((a, b) => b.date - a.date));
  }, []);
  useEffect(() => {
    const update = () => { void refresh().catch(() => {}); };
    update();
    const incoming = Notifications.addNotificationReceivedListener(update);
    const active = AppState.addEventListener("change", state => {
      if (state === "active") update();
    });
    return () => { incoming.remove(); active.remove(); };
  }, [refresh]);
  const settings = status === "Registered" || status === "Notifications off";
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView contentContainerStyle={{ padding: 24, gap: 18 }}>
        <Text style={{ color: colors.primary, fontWeight: "700", letterSpacing: 2 }}>GMACKO</Text>
        <Text style={{ color: colors.foreground, fontSize: 34, fontWeight: "700" }}>Homelab alerts</Text>
        <View style={{ backgroundColor: colors.card, padding: 20, borderRadius: 18, gap: 12 }}>
          <Text style={{ color: colors.muted2 }}>Push notifications · This iPhone</Text>
          <Text accessibilityLiveRegion="polite" style={{ color: status === "Registered" ? colors.success : colors.foreground, fontSize: 22, fontWeight: "600" }}>{status}</Text>
          <Pressable accessibilityRole="button" onPress={settings ? () => void Linking.openSettings() : retry} style={{ paddingVertical: 14 }}>
            <Text style={{ color: colors.primary, fontWeight: "600" }}>{settings ? "Open iPhone settings" : "Retry registration"}</Text>
          </Pressable>
        </View>
        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 20 }}>Notification Center</Text>
        {!alerts.length && <Text style={{ color: colors.muted2 }}>No current notifications. Alerts you clear on this phone disappear here too.</Text>}
        {alerts.map(({ request, date }) => (
          <View key={request.identifier} style={{ backgroundColor: colors.card, padding: 18, borderRadius: 16, gap: 8 }}>
            <Text style={{ color: colors.muted2 }}>{new Date(date).toLocaleString()}</Text>
            <Text style={{ color: colors.foreground, fontWeight: "700" }}>{request.content.title}</Text>
            <Text style={{ color: colors.foreground }}>{request.content.body}</Text>
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

export default function ThreadsScreen() {
  return Constants.expoConfig?.extra?.standalone ? <Alerts /> : <ThreadWorkspace />;
}

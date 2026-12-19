import { useEffect, useRef } from "react";
import * as Notifications from "expo-notifications";
import type { EventSubscription } from "expo-notifications";
import { AppState, Platform } from "react-native";
import Constants from "expo-constants";
import { registerIPhone } from "./register-iphone";
import { useRouter } from "expo-router";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

export function usePushNotifications() {
  const router = useRouter();
  const responseListener = useRef<EventSubscription | null>(null);

  useEffect(() => {
    const key = process.env.EXPO_PUBLIC_PREFLIGHT_PUSH_REGISTER_KEY;
    const enabled = Platform.OS === "ios" && __DEV__ &&
      Constants.expoConfig?.ios?.bundleIdentifier === "io.gmac.gmacko.dev" &&
      key?.startsWith("pfpr_");
    let current: AbortController | undefined;
    let disposed = false;
    async function refresh(initial = false, rotatedToken?: Notifications.DevicePushToken) {
      if (!initial && !enabled) return;
      current?.abort();
      const controller = new AbortController();
      current = controller;
      try {
        const permission = initial ? await Notifications.requestPermissionsAsync()
          : await Notifications.getPermissionsAsync();
        if (!enabled || !key || !permission.granted || disposed || controller.signal.aborted) return;
        const token = rotatedToken ?? await Notifications.getDevicePushTokenAsync();
        if (disposed || controller.signal.aborted || token.type !== "ios") return;
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          await registerIPhone(key, token.data, controller.signal);
        } finally {
          clearTimeout(timer);
        }
      } catch {
        if (!disposed && !controller.signal.aborted) console.warn("Push registration unavailable");
      }
    }
    void refresh(true);
    const rotated = enabled ? Notifications.addPushTokenListener(token => void refresh(false, token)) : null;
    const foreground = enabled ? AppState.addEventListener("change", state => {
      if (state === "active") void refresh();
    }) : null;

    // Handle notification taps — navigate to explore screen
    responseListener.current =
      Notifications.addNotificationResponseReceivedListener((response) => {
        const threadId = response.notification.request.content.data?.threadId;
        if (typeof threadId === "string" && threadId) {
          router.push({
            pathname: "/thread/[id]",
            params: { id: threadId, section: "explorations" },
          });
        } else {
          router.push("/explore");
        }
      });

    return () => {
      disposed = true;
      current?.abort();
      rotated?.remove();
      foreground?.remove();
      responseListener.current?.remove();
    };
  }, [router]);
}

import { useEffect, useRef, useState } from "react";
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
  const [status, setStatus] = useState("Checking notifications…");
  const [attempt, retry] = useState(0);
  const router = useRouter();
  const responseListener = useRef<EventSubscription | null>(null);

  useEffect(() => {
    const bundle = Constants.expoConfig?.ios?.bundleIdentifier;
    const key = bundle === "io.gmac.gmacko"
      ? process.env.EXPO_PUBLIC_GMACKO_REGISTER_KEY
      : process.env.EXPO_PUBLIC_PREFLIGHT_PUSH_REGISTER_KEY;
    const enabled = Platform.OS === "ios" && (__DEV__ || Constants.expoConfig?.extra?.standalone === true) &&
      (bundle === "io.gmac.gmacko.dev" || bundle === "io.gmac.gmacko") &&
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
        if (disposed || controller.signal.aborted) return;
        if (!permission.granted) return setStatus("Notifications off");
        if (!enabled || !key) return setStatus("Registration unavailable");
        setStatus("Connecting to Apple…");
        const token = rotatedToken ?? await Notifications.getDevicePushTokenAsync();
        if (disposed || controller.signal.aborted) return;
        if (token.type !== "ios") return setStatus("Registration unavailable");
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          await registerIPhone(key, token.data, controller.signal, fetch, bundle);
          if (!disposed && current === controller) setStatus("Registered");
        } finally {
          clearTimeout(timer);
        }
      } catch {
        if (!disposed && current === controller) setStatus("Registration failed");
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
          router.navigate("/");
        }
      });

    return () => {
      disposed = true;
      current?.abort();
      rotated?.remove();
      foreground?.remove();
      responseListener.current?.remove();
    };
  }, [router, attempt]);
  return { status, retry: () => retry(value => value + 1) };
}

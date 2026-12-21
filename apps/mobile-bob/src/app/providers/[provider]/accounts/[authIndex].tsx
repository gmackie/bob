import { ActivityIndicator, View } from "react-native";
import { Redirect, useLocalSearchParams } from "expo-router";

import { AccountScreen } from "~/features/accounts/AccountScreen";
import { providerRoute } from "~/features/accounts/provider-screen-model";
import { authClient } from "~/utils/auth";

/**
 * /providers/<provider>/accounts/<authIndex>: one provider account. Account
 * pushes deep-link here (see getNotificationTargetHref).
 */
export default function ProviderAccountScreen() {
  const { data: session, isPending } = authClient.useSession();
  const params = useLocalSearchParams<{ provider: string; authIndex: string }>();
  const provider = providerRoute(params.provider).accountsProvider;
  const authIndex = Array.isArray(params.authIndex) ? params.authIndex[0] : params.authIndex;

  if (isPending) {
    return (
      <View className="bg-background flex-1 items-center justify-center">
        <ActivityIndicator />
      </View>
    );
  }
  if (!session) return <Redirect href="/" />;
  if (!authIndex) return <Redirect href="/providers" />;
  return <AccountScreen key={`${provider}|${authIndex}`} provider={provider} authIndex={authIndex} />;
}

import { ActivityIndicator, View } from "react-native";
import { Redirect } from "expo-router";

import { ProvidersIndexScreen } from "~/features/accounts/ProvidersIndexScreen";
import { authClient } from "~/utils/auth";

/** /providers: every provider the inference proxy holds accounts for. */
export default function ProvidersScreen() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) {
    return (
      <View className="bg-background flex-1 items-center justify-center">
        <ActivityIndicator />
      </View>
    );
  }
  if (!session) return <Redirect href="/" />;
  return <ProvidersIndexScreen />;
}

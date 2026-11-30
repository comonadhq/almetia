import type { Session } from "@supabase/supabase-js";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { AppState } from "react-native";
import {
  getMobileSupabaseClient,
  signOutMobile,
  type SignOutMobileOptions,
  type SignOutMobileResult,
} from "./supabase";

interface MobileAuthState {
  readonly session: Session | null;
  readonly userEmail: string | null;
  readonly loading: boolean;
  readonly configured: boolean;
  readonly signOut: (
    options?: SignOutMobileOptions,
  ) => Promise<SignOutMobileResult>;
}

const MobileAuthContext = createContext<MobileAuthState>({
  session: null,
  userEmail: null,
  loading: false,
  configured: false,
  signOut: async () => ({
    status: "signed_out",
    discardedPendingCount: 0,
    warned: false,
  }),
});

export function MobileAuthProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const client = getMobileSupabaseClient();
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(client !== null);

  useEffect(() => {
    if (client === null) {
      setLoading(false);
      return;
    }

    let active = true;
    void client.auth
      .getSession()
      .then(({ data }) => {
        if (active) {
          setSession(data.session);
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    const { data: authSub } = client.auth.onAuthStateChange(
      (_event, nextSession) => {
        setSession(nextSession);
      },
    );

    const appStateSub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void client.auth.startAutoRefresh();
      } else {
        void client.auth.stopAutoRefresh();
      }
    });

    return () => {
      active = false;
      authSub.subscription.unsubscribe();
      appStateSub.remove();
    };
  }, [client]);

  return (
    <MobileAuthContext.Provider
      value={{
        session,
        userEmail: session?.user.email ?? null,
        loading,
        configured: client !== null,
        signOut: signOutMobile,
      }}
    >
      {children}
    </MobileAuthContext.Provider>
  );
}

export function useMobileAuth(): MobileAuthState {
  return useContext(MobileAuthContext);
}

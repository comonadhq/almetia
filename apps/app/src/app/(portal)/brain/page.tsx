import { permanentRedirect } from "next/navigation";

export default function LegacyBrainRedirectPage() {
  permanentRedirect("/search");
}

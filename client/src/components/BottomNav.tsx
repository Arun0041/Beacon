import { BookOpen, Home, MapPin, MessageSquare, Navigation, Siren, UserRound } from "lucide-react";
import { NavLink } from "react-router-dom";
import { useT } from "../lib/i18n";

const items = [
  { to: "/", icon: Siren, tkey: "nav.home", end: true },
  { to: "/map", icon: MapPin, tkey: "nav.map" },
  { to: "/offline-map", icon: Navigation, tkey: "nav.offline" },
  { to: "/family", icon: Home, tkey: "nav.family" },
  { to: "/chat", icon: MessageSquare, tkey: "nav.chat" },
  { to: "/wiki", icon: BookOpen, tkey: "nav.guides" },
  { to: "/profile", icon: UserRound, tkey: "nav.profile" },
];

export default function BottomNav() {
  const t = useT();
  return (
    <nav className="fixed bottom-0 left-0 right-0 z-40 border-t border-line bg-surface/95 backdrop-blur">
      <div className="mx-auto flex max-w-[520px] pb-[max(env(safe-area-inset-bottom),4px)] pt-1.5">
        {items.map(({ to, icon: Icon, tkey, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            className={({ isActive }) =>
              `flex flex-1 flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10.5px] font-medium transition-colors ${
                isActive ? "text-blue" : "text-ink3 hover:text-ink2"
              }`
            }
          >
            {({ isActive }) => (
              <>
                <Icon size={21} strokeWidth={isActive ? 2.3 : 1.9} />
                {t(tkey)}
              </>
            )}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}

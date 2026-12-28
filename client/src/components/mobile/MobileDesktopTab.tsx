import { DesktopPage } from "../../pages/DesktopPage";
import type { FriendHost } from "../../types";
import { MobileTrackpadDeck } from "./MobileTrackpadDeck";

export function MobileDesktopTab({ host, active }: { host: FriendHost; active: boolean }) {
  return (
    <div
      className={`mobile-desktop-tab ${active ? "" : "hidden"}`}
      aria-hidden={!active}
      style={{ display: active ? undefined : "none" }}
      data-host={host.id}
    >
      <div className="mobile-desktop-zoom-clip">
        <div className="mobile-desktop-zoom-stage">
          <div className="mobile-desktop-embed">
            <DesktopPage persist mobile />
          </div>
        </div>
      </div>
      <MobileTrackpadDeck active={active} />
    </div>
  );
}

import { DesktopPage } from "../../pages/DesktopPage";
import type { FriendHost } from "../../types";
import { MobileTrackpadDeck } from "./MobileTrackpadDeck";

export function MobileDesktopTab({
  host,
  active,
  landscapeTheater = false,
  landscapeUi = false,
  onToggleLandscapeUi,
}: {
  host: FriendHost;
  active: boolean;
  landscapeTheater?: boolean;
  landscapeUi?: boolean;
  onToggleLandscapeUi?: () => void;
}) {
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
            <DesktopPage
              persist
              mobile
              landscapeTheater={landscapeTheater}
              landscapeUi={landscapeUi}
              onToggleLandscapeUi={onToggleLandscapeUi}
            />
          </div>
        </div>
      </div>
      <MobileTrackpadDeck active={active && !landscapeTheater} />
    </div>
  );
}

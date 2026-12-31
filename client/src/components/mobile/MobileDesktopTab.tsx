import { useState } from "react";
import { readHandedness, writeHandedness, type Handedness } from "../../viewerPrefs";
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
  const [handedness, setHandedness] = useState<Handedness>(() => readHandedness());
  const landscape = landscapeTheater || landscapeUi;
  const swapHands = () => {
    setHandedness((prev) => {
      const next = prev === "left" ? "right" : "left";
      writeHandedness(next);
      return next;
    });
  };
  return (
    <div
      className={`mobile-desktop-tab ${active ? "" : "hidden"} ${landscape ? `is-landscape hand-${handedness}` : "is-portrait"}`}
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
              sessionVisible={active}
              landscapeTheater={landscapeTheater}
              landscapeUi={landscapeUi}
              onToggleLandscapeUi={onToggleLandscapeUi}
            />
          </div>
        </div>
      </div>
      <MobileTrackpadDeck
        active={active}
        landscape={landscapeTheater}
        handedness={handedness}
        onSwapHands={swapHands}
      />
    </div>
  );
}

// The bottom tab bar: Alerts (with the unread count), Notes and Send (photos into a chat).
import { Bell, Camera, Pencil } from "./icons";

export function Tabs() {
  return (
    <nav className="tabs">
      <button className="tab" data-offer="box:links.setPhone" data-page="alerts">
        <Bell />
        Alerts
        <span className="badge zero" id="badge">
          0
        </span>
      </button>
      <button className="tab" data-offer="box:links.setPhone" data-page="notes">
        <Pencil />
        Notes
      </button>
      <button className="tab" data-offer="box:links.setPhone" data-page="send">
        <Camera />
        Send
      </button>
    </nav>
  );
}

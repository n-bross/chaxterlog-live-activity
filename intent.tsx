import { Intent, Script } from "scripting"
import { readAutomationDiagnostic, remindIfAbsent, scheduledArrive, scheduledLeave } from "./automation"
import { ZEUS_LOG_PARAM } from "./config"

// Use Scripting's "Run Script" action, not "Run Script in App" or "Open URL".
// The automation must be able to finish without opening an app or asking for unlock.
const input = (Intent.shortcutParameter?.type === "text" ? String(Intent.shortcutParameter.value) : Intent.textsParameter?.[0] ?? "").trim().toLowerCase()

async function run() {
  let message: string
  try {
    if (/^(diagnose|diagnostic)$/.test(input)) {
      message = readAutomationDiagnostic()
    } else if (/^(protokoll|log|zeuslog)$/.test(input)) {
      message = `ZeusX-Aufzeichnung öffnen: ${Script.createRunSingleURLScheme(Script.name, { [ZEUS_LOG_PARAM]: "1" })}`
    } else if (/^(erinnern|remind)$/.test(input)) {
      const reminder = await remindIfAbsent()
      if (reminder.kind === "present") message = "ChaxterLog: Du bist schon angekommen, keine Erinnerung nötig."
      else message = reminder.notified ? "ChaxterLog: Erinnerung zum Starten geschickt." : "ChaxterLog: Bitte Mitteilungen für Scripting erlauben."
    } else if (/^(gehen|leave|verlassen|depart|departure)$/.test(input)) {
      const departure = await scheduledLeave()
      if (departure.kind === "tentative") {
        message = departure.notified
          ? "ChaxterLog: Früher als üblich gegangen. Live Activity bleibt, Nachfrage folgt, falls du nicht zurückkommst."
          : "ChaxterLog: Früher als üblich gegangen. Live Activity bleibt. Bitte Mitteilungen für Scripting erlauben."
        Script.exit(Intent.text(message))
        return
      }
      const result = departure.result
      if (result.pending) {
        message = result.notificationsScheduled ? "ChaxterLog: Ausstempeln vorgemerkt, Mitteilung geplant." : "ChaxterLog: Ausstempeln vorgemerkt. Bitte Mitteilungen für Scripting erlauben."
      } else {
        message = "ChaxterLog: Verlassen verarbeitet, keine offene Ausstempelung."
      }
    } else if (/^(ankommen|arrive|arrival)?$/.test(input)) {
      const arrival = await scheduledArrive()
      if (arrival.kind === "outside") {
        message = arrival.notified
          ? "ChaxterLog: Ankunft außerhalb der üblichen Arbeitszeit. Mitteilung antippen, um trotzdem zu starten."
          : "ChaxterLog: Ankunft außerhalb der üblichen Arbeitszeit. Bitte Mitteilungen für Scripting erlauben."
        Script.exit(Intent.text(message))
        return
      }
      const result = arrival.result
      if (result.activityReady) {
        message = "ChaxterLog: Live Activity gestartet oder aktualisiert."
        if (!result.notificationsScheduled) message += " Bitte Mitteilungen für Scripting erlauben, damit Erinnerungen ankommen."
      } else if (result.pending) {
        // Only the immediate notification decides whether the user can start the activity by tapping.
        message = result.launchNotificationScheduled ? "ChaxterLog: Ankommen gespeichert. Mitteilung antippen, um die Live Activity zu starten." : "ChaxterLog: Ankommen gespeichert. Bitte Mitteilungen für Scripting erlauben und ChaxterLog manuell öffnen."
        if (result.launchNotificationScheduled && !result.remindersScheduled) message += " Einige Erinnerungen konnten nicht geplant werden."
        if (result.startError) message += ` Grund: ${result.startError}`
      } else {
        message = "ChaxterLog: Direkter Start nicht möglich. ChaxterLog manuell öffnen."
        if (result.startError) message += ` Grund: ${result.startError}`
      }
    } else {
      message = "ChaxterLog: Als Eingabe bitte „ankommen“, „gehen“ oder „erinnern“ verwenden."
    }
  } catch (error) {
    message = `ChaxterLog: Hintergrundaktion fehlgeschlagen: ${String(error)}`
  }
  Script.exit(Intent.text(message))
}

run()

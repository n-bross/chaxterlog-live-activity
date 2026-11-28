import { Intent, Script } from "scripting"
import { arrive, leave, readAutomationDiagnostic } from "./automation"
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
    } else if (/^(gehen|leave|verlassen|depart|departure)$/.test(input)) {
      const result = await leave()
      if (result.pending) {
        message = result.notificationsScheduled ? "ChaxterLog: Ausstempeln vorgemerkt, Mitteilung geplant." : "ChaxterLog: Ausstempeln vorgemerkt. Bitte Mitteilungen für Scripting erlauben."
      } else {
        message = "ChaxterLog: Verlassen verarbeitet, keine offene Ausstempelung."
      }
    } else if (/^(ankommen|arrive|arrival)?$/.test(input)) {
      const result = await arrive(true)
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
      message = "ChaxterLog: Als Eingabe bitte „ankommen“ oder „gehen“ verwenden."
    }
  } catch (error) {
    message = `ChaxterLog: Hintergrundaktion fehlgeschlagen: ${String(error)}`
  }
  Script.exit(Intent.text(message))
}

run()

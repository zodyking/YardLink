import CoreImage.CIFilterBuiltins
import QuickLook
import SwiftUI

struct MoreView: View {
    @EnvironmentObject private var model: AppModel
    let user: SessionUser
    @State private var confirmingDisconnect = false
    @State private var emailTopics: [String] = []
    @State private var emailPrefs: [String: Bool] = [:]
    @State private var emailAvailable = true
    @State private var savingTopic: String?
    @State private var emailError: String?
    @State private var connection: AccountInfo.Connection?
    @State private var exporting = false
    @State private var exportedFile: URL?
    @State private var exportError: String?
    @ObservedObject private var rootTap = TabRootTap.shared
    @State private var path = NavigationPath()
    @AppStorage(Voice.enabledKey) private var voicePrompts = true

    private var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = info?["CFBundleVersion"] as? String ?? "1"
        return "\(short) (\(build))"
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    PageHeader("More")

                    profileCard

                    SectionTitle(text: "Notifications")
                    VStack(spacing: 0) {
                        ForEach(emailTopics, id: \.self) { topic in
                            MoreRow(symbol: "envelope.fill", title: Self.topicLabel(topic)) {
                                Toggle(Self.topicLabel(topic), isOn: emailBinding(for: topic))
                                    .labelsHidden()
                                    .disabled(savingTopic != nil)
                            }
                            Divider().padding(.leading, 52)
                        }
                        MoreRow(symbol: "speaker.wave.2.fill", title: "Talk Back") {
                            Toggle("Talk Back", isOn: $voicePrompts).labelsHidden()
                        }
                    }
                    .cardSurface()
                    if let emailError {
                        Text(emailError).font(.footnote).foregroundColor(Brand.danger)
                    } else if !emailTopics.isEmpty && !emailAvailable {
                        Text("Email isn't set up for your company yet; your choices are saved for when it is.")
                            .font(.footnote)
                            .foregroundColor(Brand.muted)
                    }

                    SectionTitle(text: "Employer Connection")
                    EmployerConnectionCard(companyName: user.companyName, connection: connection)

                    SectionTitle(text: "Tools")
                    VStack(spacing: 0) {
                        Button {
                            Task { await exportLocations() }
                        } label: {
                            MoreRow(symbol: "square.and.arrow.down", title: exporting ? "Preparing…" : "Export Locations") {
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundColor(Brand.muted)
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(exporting)
                    }
                    .cardSurface()
                    if let exportError {
                        Text(exportError).font(.footnote).foregroundColor(Brand.danger)
                    }

                    VStack(spacing: 12) {
                        Button("Sign Out") { Task { await model.signOut() } }
                            .buttonStyle(SecondaryButtonStyle())
                        Button("Disconnect From Employer") { confirmingDisconnect = true }
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(Brand.danger)
                            .frame(minHeight: 44)
                        Text("Yard Link \(version)")
                            .font(.caption)
                            .foregroundColor(Brand.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 12)
                }
                .padding(16)
                .padding(.bottom, 80)
            }
            .screenBackground()
            .brandScreen()
            .quickLookPreview($exportedFile)
            .task { await loadAccount() }
            .confirmPrompt(
                "Disconnect from \(user.companyName)?",
                message: "You will be signed out and will need to scan an employer code again.",
                isPresented: $confirmingDisconnect,
                cancelLabel: "Stay Connected",
                actions: [.destructive("Disconnect") { model.disconnect() }]
            )
            .onChange(of: rootTap.event) { event in
                // Tapping More again while already on More pops back to it.
                guard event?.screen == AnyHashable(MainTabs.Screen.more) else { return }
                path = NavigationPath()
            }
        }
    }

    /// Who is signed in, with the way into their account settings.
    private var profileCard: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text(initials)
                    .font(.title3.weight(.bold))
                    .foregroundColor(.white)
                    .frame(width: 56, height: 56)
                    .background(Brand.navy)
                    .clipShape(Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(user.fullName)
                        .font(.title3.weight(.bold))
                        .foregroundColor(Brand.navy)
                    Text("\(user.roleLabel) · \(user.companyName)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(Brand.ink)
                    Text(user.email)
                        .font(.footnote)
                        .foregroundColor(Brand.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            Divider()
            NavigationLink {
                AccountSettingsView(user: user)
            } label: {
                MoreRow(symbol: "person.crop.circle", title: "Account Settings") {
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundColor(Brand.muted)
                }
            }
            .buttonStyle(.plain)
        }
        .cardSurface()
    }

    private var initials: String {
        let letters = [user.firstName.first, user.lastName.first].compactMap { $0 }
        return letters.isEmpty ? "?" : String(letters).uppercased()
    }

    /// Fetch the location directory and open it, ready to share.
    private func exportLocations() async {
        guard let api = model.api else { return }
        exporting = true
        exportError = nil
        defer { exporting = false }
        do {
            let data = try await api.data("/api/locations/export")
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("yard-link-locations.csv")
            try data.write(to: url, options: .atomic)
            exportedFile = url
        } catch {
            exportError = model.handle(error)
        }
    }

    // MARK: Email copies

    private static func topicLabel(_ topic: String) -> String {
        switch topic {
        case "assignments": return "Email work assignments"
        case "messages": return "Email new messages"
        case "signups": return "Email new sign-ups"
        default: return "Email \(topic)"
        }
    }

    private func emailBinding(for topic: String) -> Binding<Bool> {
        Binding(
            get: { emailPrefs[topic] ?? false },
            set: { wanted in Task { await setEmail(topic, wanted) } }
        )
    }

    private func loadAccount() async {
        guard let api = model.api else { return }
        do {
            let account: AccountInfo = try await api.get("/api/account")
            emailTopics = account.notifications.emailTopics
            emailPrefs = account.notifications.emailPrefs
            emailAvailable = account.notifications.emailAvailable
            connection = account.connection
        } catch {
            _ = model.handle(error)
        }
    }

    /// Saves one switch. It goes back to where it was if the server says no,
    /// so the screen never shows a choice that was not saved.
    private func setEmail(_ topic: String, _ wanted: Bool) async {
        guard let api = model.api, savingTopic == nil else { return }
        let before = emailPrefs[topic] ?? false
        savingTopic = topic
        emailError = nil
        emailPrefs[topic] = wanted
        do {
            let result: EmailPrefsResult = try await api.patch("/api/account/email-prefs", body: [topic: wanted])
            emailPrefs = result.prefs
        } catch {
            emailPrefs[topic] = before
            emailError = model.handle(error)
        }
        savingTopic = nil
    }
}

/// One line in a More card: an icon, a title, and whatever sits on the right.
private struct MoreRow<Trailing: View>: View {
    let symbol: String
    let title: String
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: symbol)
                .font(.body.weight(.semibold))
                .foregroundColor(Brand.linkBlue)
                .frame(width: 24)
            Text(title)
                .font(.body)
                .foregroundColor(Brand.navy)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 54)
        .contentShape(Rectangle())
    }
}

/// How a coworker joins this employer: the QR code to scan, the join code to
/// type at sign-up, and the connection link to send.
private struct EmployerConnectionCard: View {
    let companyName: String
    let connection: AccountInfo.Connection?

    @State private var copied: String?

    var body: some View {
        VStack(spacing: 16) {
            HStack(spacing: 10) {
                Image(systemName: "building.2.fill")
                    .foregroundColor(Brand.linkBlue)
                Text(companyName)
                    .font(.headline)
                    .foregroundColor(Brand.navy)
                Spacer(minLength: 0)
            }

            if let connection {
                if let qr = Self.qrImage(connection.link) {
                    Image(uiImage: qr)
                        .interpolation(.none)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 180, height: 180)
                        .padding(12)
                        .background(Color.white)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Brand.line, lineWidth: 1))
                        .accessibilityLabel("Employer connection QR code")
                }
                Text("Scan to connect")
                    .font(.footnote)
                    .foregroundColor(Brand.muted)

                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("JOIN CODE")
                            .font(.caption2.weight(.bold))
                            .tracking(0.8)
                            .foregroundColor(Brand.muted)
                        Text(connection.joinCode)
                            .font(.system(.title3, design: .monospaced).weight(.bold))
                            .foregroundColor(Brand.navy)
                            .textSelection(.enabled)
                    }
                    Spacer(minLength: 8)
                    copyButton(connection.joinCode, label: "Copy")
                }
                .padding(14)
                .background(Brand.mist)
                .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))

                copyButton(connection.link, label: "Copy Connection Link", wide: true)
            } else {
                ProgressView().frame(height: 80)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity)
        .cardSurface()
    }

    private func copyButton(_ text: String, label: String, wide: Bool = false) -> some View {
        Button {
            UIPasteboard.general.string = text
            copied = text
            Task {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if copied == text { copied = nil }
            }
        } label: {
            Label(copied == text ? "Copied" : label, systemImage: copied == text ? "checkmark" : "doc.on.doc")
        }
        .buttonStyle(SecondaryButtonStyle())
        .fixedSize(horizontal: !wide, vertical: false)
    }

    /// The connection link drawn as a QR code, crisp at any size.
    private static func qrImage(_ text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cgImage = CIContext().createCGImage(output, from: output.extent)
        else { return nil }
        return UIImage(cgImage: cgImage)
    }
}

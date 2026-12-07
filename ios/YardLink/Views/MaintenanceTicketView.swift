import QuickLook
import SwiftUI
import UIKit

/// One repair ticket: the inspection it came from, every defect with its
/// photos and status. The driver runs the repairs: in the shop, then fixed,
/// or sent back with a note and photos if a fix didn't hold. The ticket
/// closes when every defect is fixed. It goes out as a PDF or a text.
struct MaintenanceTicketView: View {
    @EnvironmentObject private var model: AppModel
    let reportId: String
    var onChanged: () -> Void = {}

    @State private var detail: MaintenanceDetail?
    @State private var catalog: MaintenanceCatalog?
    @State private var errorMessage: String?
    @State private var acting: ActionTarget?
    @State private var zoneFilter: String?
    @State private var showingAllHistory = false

    @State private var pdf: URL?
    @State private var openingPdf = false
    @State private var texting = false
    @State private var preparingText = false
    @State private var textPhotos: [(data: Data, fileName: String)] = []
    @State private var textDocuments: [(data: Data, fileName: String, typeIdentifier: String)] = []

    struct ActionTarget: Identifiable {
        let id = UUID()
        let defect: MaintenanceDetail.Defect?
        let action: String
        let label: String
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let errorMessage { ErrorBanner(message: errorMessage) }
                if let detail {
                    content(detail)
                } else if errorMessage == nil {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 240)
                }
            }
            .padding(16)
            .padding(.bottom, 40)
        }
        .screenBackground()
        .navigationTitle("Repair Ticket")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { acting = ActionTarget(defect: nil, action: "NOTE", label: "Note") } label: { Label("Add a Note or Photo", systemImage: "square.and.pencil") }
                    if let detail {
                        Button { UIPasteboard.general.string = detail.smsText } label: { Label("Copy as Text", systemImage: "doc.on.doc") }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("More")
            }
        }
        .quickLookPreview($pdf)
        .sheet(isPresented: $texting) {
            MessageComposer(body: detail?.smsText ?? "", attachments: textPhotos, documents: textDocuments)
                .ignoresSafeArea()
        }
        .sheet(item: $acting) { target in
            if let detail {
                DefectUpdateSheet(reportId: detail.report.id, target: target) { updated in
                    self.detail = updated
                    onChanged()
                }
                .sheetChrome()
            }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    // MARK: Content

    @ViewBuilder
    private func content(_ detail: MaintenanceDetail) -> some View {
        let r = detail.report
        let checked = detail.defects.filter { $0.state == .verified }.count

        // Hero.
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(r.inspectionTypeLabel.uppercased())
                        .font(.system(size: 10, weight: .heavy))
                        .tracking(0.8)
                        .foregroundColor(Brand.sky)
                    Text(r.number)
                        .font(.system(size: 28, weight: .heavy, design: .monospaced))
                        .foregroundColor(.white)
                    Text(Format.dateTime(r.inspectedAt))
                        .font(.footnote)
                        .foregroundColor(.white.opacity(0.75))
                }
                Spacer()
                HStack(spacing: 5) {
                    Image(systemName: r.state.symbol)
                    Text(r.statusLabel)
                }
                .font(.caption.weight(.bold))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .foregroundColor(.white)
                .background(r.state.color)
                .clipShape(Capsule())
            }
            HStack(spacing: 8) {
                if let t = r.tractorNumber { unitChip("truck.box.fill", "Truck \(t)") }
                if let c = r.chassisNumber { unitChip("rectangle.split.3x1.fill", c) }
                if let b = r.containerNumber { unitChip("shippingbox.fill", b) }
            }
            if !detail.defects.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("\(checked) of \(detail.defects.count) fixed")
                        Spacer()
                        if r.oosCount > 0 {
                            Label("\(r.oosCount) out of service", systemImage: "xmark.octagon.fill").foregroundColor(Color(red: 1, green: 0.62, blue: 0.58))
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundColor(.white.opacity(0.85))
                    RepairProgressBar(done: checked, total: detail.defects.count, color: Brand.sky, track: Color.white.opacity(0.18))
                }
            }
        }
        .padding(18)
        .background(
            LinearGradient(colors: [Brand.navy, Brand.navyDeep], startPoint: .topLeading, endPoint: .bottomTrailing)
        )
        .clipShape(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
        .shadow(color: Brand.navy.opacity(0.25), radius: 12, x: 0, y: 6)

        Group {
            if !r.safeToOperate && r.active {
                Banner(
                    kind: .error,
                    title: "Not safe to operate",
                    message: r.oosCount > 0
                        ? "Don't run this truck until the out-of-service \(r.oosCount == 1 ? "defect is" : "defects are") fixed."
                        : "You marked this truck not safe to run. Hold it until the defects are fixed."
                )
            }
            if r.state == .closed {
                Banner(kind: .success, title: "Ticket closed", message: "Every defect is fixed.")
            }

            // Quick actions.
            HStack(spacing: 10) {
                quickAction(openingPdf ? "Opening…" : "PDF", "doc.richtext.fill") { Task { await openPdf() } }
                if MessageComposer.isAvailable {
                    quickAction(preparingText ? "Preparing…" : "Text", "message.fill") { Task { await openText() } }
                }
                ShareLink(item: detail.smsText) {
                    quickTile("Share", "square.and.arrow.up")
                }
                .buttonStyle(.plain)
            }
        }

        // Diagram of where the defects are.
        if !detail.defects.isEmpty {
            Card {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Where the defects are").font(.subheadline.weight(.bold)).foregroundColor(Brand.navy)
                        Text(zoneFilter == nil ? "Tap a marker to see just that area." : "Showing one area.")
                            .font(.caption).foregroundColor(Brand.muted)
                    }
                    Spacer()
                    if zoneFilter != nil {
                        Button("Show all") { zoneFilter = nil }.font(.caption.weight(.bold))
                    }
                }
                TruckDiagramView(
                    marks: marks(detail),
                    selected: zoneFilter,
                    showsContainer: r.containerNumber != nil || detail.defects.contains { $0.zoneId == "k_box" },
                    defectsOnly: true,
                    onTap: { id in
                        if detail.defects.contains(where: { $0.zoneId == id }) {
                            zoneFilter = zoneFilter == id ? nil : id
                        }
                    }
                )
            }
        }

        defectSections(detail)
        footerSections(detail)
    }

    @ViewBuilder
    private func defectSections(_ detail: MaintenanceDetail) -> some View {
        let r = detail.report
        // Waiting on the driver.
        let toCheck = detail.defects.filter { $0.state == .repaired }
        if !toCheck.isEmpty {
            SectionTitle(text: "Check these repairs")
            ForEach(toCheck) { defect in
                DefectCard(detail: detail, defect: defect, highlight: true) { action in
                    acting = ActionTarget(defect: defect, action: action.id, label: action.label)
                }
            }
        }

        let rest = detail.defects.filter { $0.state != .repaired && (zoneFilter == nil || $0.zoneId == zoneFilter) }
        if !rest.isEmpty {
            SectionTitle(text: zoneFilter.map { id in detail.defects.first { $0.zoneId == id }?.zoneLabel ?? "Defects" } ?? "Defects")
            ForEach(rest) { defect in
                DefectCard(detail: detail, defect: defect, highlight: false) { action in
                    acting = ActionTarget(defect: defect, action: action.id, label: action.label)
                }
            }
        }

        if detail.defects.isEmpty {
            Card {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.seal.fill").font(.largeTitle).foregroundColor(Brand.ok)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("No defects found").font(.headline).foregroundColor(Brand.navy)
                        Text("\(r.zonesChecked.count) areas inspected and in good order.").font(.footnote).foregroundColor(Brand.muted)
                    }
                }
            }
        }

        if !detail.reportPhotoIds.isEmpty {
            SectionTitle(text: "Inspection photos")
            ServerPhotoRow(photoIds: detail.reportPhotoIds)
        }
    }

    @ViewBuilder
    private func footerSections(_ detail: MaintenanceDetail) -> some View {
        let r = detail.report
        // The inspection itself.
        SectionTitle(text: "Inspection")
        Card {
            HStack(alignment: .top, spacing: 8) {
                FactCell(label: "Driver", value: r.driverName)
                FactCell(label: "Odometer", value: r.odometer.map { "\($0.formatted()) mi" } ?? "—")
            }
            if let location = r.locationText {
                FactCell(label: "Location", value: location)
            }
            HStack(spacing: 8) {
                Image(systemName: r.safeToOperate ? "checkmark.shield.fill" : "exclamationmark.shield.fill")
                    .foregroundColor(r.safeToOperate ? Brand.ok : Brand.danger)
                Text(r.safeToOperate ? "Certified safe to operate" : "Certified NOT safe to operate")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(Brand.navy)
            }
            HStack(alignment: .lastTextBaseline) {
                Text(r.signatureName)
                    .font(.system(size: 22, design: .serif).italic())
                    .foregroundColor(Brand.navy)
                Spacer()
                Text(Format.shortDateTime(r.certifiedAt)).font(.caption).foregroundColor(Brand.muted)
            }
            if let notes = r.notes {
                Divider()
                Text(notes).font(.subheadline).foregroundColor(Brand.ink)
            }
        }

        // History.
        let newestFirst = Array(detail.updates.reversed())
        let shown = showingAllHistory ? newestFirst : Array(newestFirst.prefix(3))
        SectionTitle(text: "History")
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.element.id) { index, update in
                TimelineEntry(update: update, isLast: index == shown.count - 1)
            }
            if newestFirst.count > 3 {
                Button(showingAllHistory ? "Show less" : "Show all \(newestFirst.count)") {
                    withAnimation { showingAllHistory.toggle() }
                }
                .font(.footnote.weight(.bold))
                .padding(.top, 12)
            }
        }
        .padding(14)
        .cardSurface()
    }

    private func marks(_ detail: MaintenanceDetail) -> [String: TruckDiagramView.Mark] {
        var out: [String: TruckDiagramView.Mark] = [:]
        for id in Set(detail.defects.map(\.zoneId)) {
            let open = detail.defects.filter { $0.zoneId == id && $0.state != .verified }
            if let worst = open.map(\.severity).max(by: { $0.rank < $1.rank }) {
                out[id] = .defects(count: open.count, worst: worst)
            } else {
                out[id] = .ok
            }
        }
        return out
    }

    private func unitChip(_ symbol: String, _ text: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).font(.caption2)
            Text(text).font(.system(.caption, design: .monospaced).weight(.bold))
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .foregroundColor(.white)
        .background(Color.white.opacity(0.12))
        .clipShape(Capsule())
    }

    private func quickAction(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { quickTile(title, symbol) }
            .buttonStyle(.plain)
    }

    private func quickTile(_ title: String, _ symbol: String) -> some View {
        VStack(spacing: 6) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .semibold))
                .frame(height: 22)
            Text(title).font(.caption.weight(.bold)).lineLimit(1)
        }
        .foregroundColor(Brand.linkBlue)
        .frame(maxWidth: .infinity, minHeight: 64)
        .cardSurface(radius: Brand.controlRadius)
    }

    // MARK: Actions

    private func load() async {
        guard let api = model.api else { return }
        errorMessage = nil
        do {
            detail = try await api.get("/api/maintenance/reports/\(reportId)")
            if catalog == nil { catalog = try? await MaintenanceAPI.catalog(api) }
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func pdfData() async throws -> Data? {
        guard let api = model.api else { return nil }
        return try await api.data("/api/maintenance/reports/\(reportId)/pdf")
    }

    private func openPdf() async {
        openingPdf = true
        defer { openingPdf = false }
        do {
            guard let data = try await pdfData(), let detail else { return }
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("\(detail.report.number) Maintenance Report \(UUID().uuidString.prefix(4)).pdf")
            try data.write(to: url)
            pdf = url
        } catch {
            errorMessage = model.handle(error)
        }
    }

    /// The text, the PDF and the damage photos, handed to Messages.
    private func openText() async {
        guard let api = model.api, let detail else { return }
        preparingText = true
        defer { preparingText = false }
        var photos: [(data: Data, fileName: String)] = []
        let ids = detail.defects.flatMap(\.photoIds).prefix(10)
        for (index, id) in ids.enumerated() {
            if let data = try? await api.data(MaintenanceAPI.photoPath(id)) {
                photos.append((data, "\(detail.report.number)-photo-\(index + 1).jpg"))
            }
        }
        var docs: [(data: Data, fileName: String, typeIdentifier: String)] = []
        if let data = try? await pdfData() {
            docs.append((data, "\(detail.report.number) Maintenance Report.pdf", "com.adobe.pdf"))
        }
        textPhotos = photos
        textDocuments = docs
        texting = true
    }
}

// MARK: - A defect on the ticket

private struct DefectCard: View {
    let detail: MaintenanceDetail
    let defect: MaintenanceDetail.Defect
    let highlight: Bool
    let onAction: (MaintenanceDetail.Action) -> Void

    @State private var showingHistory = false

    private var history: [MaintenanceDetail.Update] {
        detail.updates.filter { $0.defectId == defect.id }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                Text("\(defect.number)")
                    .font(.system(size: 15, weight: .heavy))
                    .foregroundColor(.white)
                    .frame(width: 32, height: 32)
                    .background(defect.severity.color)
                    .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text(defect.zoneLabel.uppercased())
                        .font(.system(size: 10, weight: .bold))
                        .tracking(0.6)
                        .foregroundColor(Brand.muted)
                    Text(defect.title).font(.subheadline.weight(.bold)).foregroundColor(Brand.navy)
                    Text(defect.defect).font(.subheadline).foregroundColor(Brand.ink)
                }
                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                StatusPill(text: defect.severityLabel, color: defect.severity.color)
                StatusPill(text: defect.statusLabel, color: defect.state.color)
                if defect.reopenCount > 0 {
                    StatusPill(text: "Sent back \(defect.reopenCount)×", color: Brand.danger)
                }
            }

            if let notes = defect.notes {
                Text("“\(notes)”").font(.footnote.italic()).foregroundColor(Brand.ink)
            }

            if !defect.photoIds.isEmpty {
                ServerPhotoRow(photoIds: defect.photoIds, size: 84)
            }

            if let last = history.last(where: { $0.action != "REPORTED" }) {
                Button { withAnimation { showingHistory.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "clock.arrow.circlepath")
                        Text("\(last.actionLabel) · \(last.actorName) · \(Format.shortDateTime(last.createdAt))")
                            .lineLimit(1)
                        Spacer()
                        Image(systemName: showingHistory ? "chevron.up" : "chevron.down")
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundColor(Brand.muted)
                }
                .buttonStyle(.plain)
                if showingHistory {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(history.reversed().enumerated()), id: \.element.id) { index, update in
                            TimelineEntry(update: update, isLast: index == history.count - 1)
                        }
                    }
                }
            }

            let actions = defect.actions.filter { $0.id != "NOTE" }
            if highlight {
                HStack(spacing: 10) {
                    ForEach(actions) { action in
                        Button { onAction(action) } label: {
                            Label(action.label, systemImage: action.id == "VERIFY" ? "checkmark.circle.fill" : "arrow.uturn.backward.circle.fill")
                        }
                        .buttonStyle(VerifyButtonStyle(color: action.id == "VERIFY" ? Brand.ok : Brand.danger))
                    }
                }
            } else {
                HStack(spacing: 8) {
                    ForEach(actions) { action in
                        let fixes = action.id == "MARK_REPAIRED"
                        Button { onAction(action) } label: {
                            Label(action.label, systemImage: fixes ? "checkmark.circle.fill" : action.id == "REOPEN" ? "arrow.uturn.backward" : "wrench.adjustable")
                                .font(.caption.weight(.bold))
                                .padding(.horizontal, 12)
                                .frame(minHeight: 36)
                                .foregroundColor(fixes ? .white : Brand.navy)
                                .background(fixes ? Brand.ok : Brand.mist)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(fixes ? Color.clear : Brand.line))
                        }
                        .buttonStyle(.plain)
                    }
                    Button { onAction(.init(id: "NOTE", label: "Note")) } label: {
                        Label("Photo / note", systemImage: "camera.fill")
                            .font(.caption.weight(.bold))
                            .padding(.horizontal, 12)
                            .frame(minHeight: 36)
                            .foregroundColor(Brand.linkBlue)
                            .background(Brand.skyWash)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(Brand.paper)
        .clipShape(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2).fill(defect.severity.color).frame(width: 4).padding(.vertical, 10)
        }
        .overlay(
            RoundedRectangle(cornerRadius: Brand.radius, style: .continuous)
                .stroke(highlight ? Brand.linkBlue : Brand.line, lineWidth: highlight ? 2 : 1)
        )
        .shadow(color: (highlight ? Brand.linkBlue : Brand.navy).opacity(highlight ? 0.18 : 0.06), radius: 10, x: 0, y: 3)
    }
}

private struct VerifyButtonStyle: ButtonStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.bold))
            .frame(maxWidth: .infinity, minHeight: 50)
            .foregroundColor(.white)
            .background(color.opacity(configuration.isPressed ? 0.8 : 1))
            .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
    }
}

private struct TimelineEntry: View {
    let update: MaintenanceDetail.Update
    let isLast: Bool

    private var color: Color {
        switch update.action {
        case "VERIFY": return Brand.ok
        case "MARK_REPAIRED": return Brand.ok
        case "START_REPAIR": return Brand.warn
        case "REOPEN": return Brand.danger
        case "REPORTED": return Brand.navy
        default: return Brand.muted
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 0) {
                Circle().fill(color).frame(width: 12, height: 12).padding(.top, 3)
                if !isLast {
                    Rectangle().fill(Brand.line).frame(width: 2).frame(maxHeight: .infinity)
                }
            }
            .frame(width: 12)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("\(update.defectNumber.map { "#\($0) " } ?? "")\(update.actionLabel)")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(Brand.navy)
                    Spacer()
                    Text(Format.shortDateTime(update.createdAt)).font(.caption).foregroundColor(Brand.muted)
                }
                Text(update.actorRole == "ADMIN" ? "\(update.actorName) · Dispatch" : update.actorName)
                    .font(.caption)
                    .foregroundColor(Brand.muted)
                if let note = update.note {
                    Text(note).font(.footnote).foregroundColor(Brand.ink)
                }
                if !update.photoIds.isEmpty {
                    ServerPhotoRow(photoIds: update.photoIds, size: 60)
                }
            }
            .padding(.bottom, isLast ? 0 : 16)
        }
    }
}

// MARK: - Moving a defect along

private struct DefectUpdateSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let reportId: String
    let target: MaintenanceTicketView.ActionTarget
    let onSaved: (MaintenanceDetail) -> Void

    @StateObject private var uploader = PhotoUploader()
    @State private var note = ""
    @State private var photos: [DraftPhoto] = []
    @State private var saving = false
    @State private var errorMessage: String?

    private var noteRequired: Bool { target.action == "REOPEN" || (target.action == "NOTE" && photos.isEmpty) }

    private var heading: String {
        switch target.action {
        case "VERIFY": return "Fixed correctly?"
        case "REOPEN": return "What still needs work?"
        case "MARK_REPAIRED": return "Mark fixed"
        case "START_REPAIR": return "In the shop"
        default: return "Add a note or photos"
        }
    }

    private var help: String {
        switch target.action {
        case "VERIFY": return "You looked at the repair and it's fixed. Once every defect is checked, the ticket closes."
        case "REOPEN": return "Say what's still wrong and add a photo. It goes back to the shop as open."
        case "MARK_REPAIRED": return "Say what was done and add a photo of the repair. If it doesn't hold, you can send it back later."
        case "START_REPAIR": return "The truck is with the shop for this one."
        default: return "Anything the shop or dispatch should see. Nothing changes status."
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }
                    if let defect = target.defect {
                        HStack(spacing: 10) {
                            Circle().fill(defect.severity.color).frame(width: 10, height: 10)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("#\(defect.number) \(defect.title)").font(.subheadline.weight(.bold)).foregroundColor(Brand.navy)
                                Text(defect.defect).font(.footnote).foregroundColor(Brand.muted)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .cardSurface()
                    }
                    Text(help).font(.footnote).foregroundColor(Brand.muted)

                    FieldLabel(text: noteRequired ? "Note" : "Note (optional)")
                    FieldBox(problem: noteRequired && errorMessage != nil && note.trimmingCharacters(in: .whitespaces).isEmpty) {
                        TextField(target.action == "REOPEN" ? "Still leaking at the chamber…" : "What you saw", text: $note, axis: .vertical)
                            .lineLimit(3...6)
                    }

                    SectionTitle(text: "Photos")
                    MaintenancePhotoStrip(
                        photos: $photos,
                        uploader: uploader,
                        prompt: target.action == "VERIFY" || target.action == "MARK_REPAIRED" ? "A photo of the finished repair is good proof." : "Show what you see."
                    )
                }
                .padding(16)
                .padding(.bottom, 90)
            }
            .scrollDismissesKeyboard(.interactively)
            .screenBackground()
            .navigationTitle(heading)
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                BottomBar {
                    Button(saving ? "Saving…" : saveLabel) { Task { await save() } }
                        .buttonStyle(target.action == "REOPEN" ? AnyButtonStyle(DangerButtonStyle()) : AnyButtonStyle(PrimaryButtonStyle()))
                        .disabled(saving)
                }
            }
        }
    }

    private var saveLabel: String {
        switch target.action {
        case "VERIFY": return "Yes, Fixed Correctly"
        case "MARK_REPAIRED": return "Mark Fixed"
        case "REOPEN": return "Send Back to the Shop"
        default: return "Save"
        }
    }

    private func save() async {
        guard let api = model.api else { return }
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if noteRequired && trimmed.isEmpty {
            errorMessage = target.action == "REOPEN" ? "Say what still needs work, so the shop knows." : "Write a note or add a photo."
            return
        }
        saving = true
        errorMessage = nil
        defer { saving = false }

        uploader.retryFailed(api: api)
        await uploader.settle()
        guard let ids = uploader.serverIds(photos) else {
            errorMessage = "Some photos haven't uploaded. Check your signal and try again."
            return
        }
        do {
            let updated: MaintenanceDetail = try await api.post(
                "/api/maintenance/reports/\(reportId)/updates",
                body: MaintenanceUpdateBody(defectId: target.defect?.id, action: target.action, note: trimmed, photoIds: ids),
                patient: true
            )
            UINotificationFeedbackGenerator().notificationOccurred(target.action == "REOPEN" ? .warning : .success)
            onSaved(updated)
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

/// Lets one button pick its style at run time.
private struct AnyButtonStyle: ButtonStyle {
    private let make: (Configuration) -> AnyView

    init<S: ButtonStyle>(_ style: S) {
        make = { AnyView(style.makeBody(configuration: $0)) }
    }

    func makeBody(configuration: Configuration) -> some View {
        make(configuration)
    }
}

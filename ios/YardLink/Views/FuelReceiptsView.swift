import SwiftUI
import UIKit

/// Snap a photo of a diesel receipt, let the server suggest the gallons and
/// total, confirm or correct them, and see the week's diesel spend at a
/// glance. Driver-facing only — this lives in the More tab, which is the
/// app's de facto Settings page, and nothing here is visible to dispatch.
struct FuelReceiptsView: View {
    @EnvironmentObject private var model: AppModel

    @State private var weeks: [FuelReceiptWeek] = []
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var capturing = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                if loading {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 160)
                } else if weeks.isEmpty {
                    EmptyNote(
                        title: "No receipts yet",
                        detail: "Snap a photo of a diesel receipt and it's tracked here, week by week."
                    )
                } else {
                    ForEach(weeks) { week in
                        FuelReceiptWeekCard(week: week, onChanged: { await load() })
                    }
                }
            }
            .padding(16)
            .padding(.bottom, 70)
        }
        .scrollDismissesKeyboard(.interactively)
        .screenBackground()
        .navigationTitle("Fuel Receipts")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .safeAreaInset(edge: .bottom) {
            BottomBar {
                Button {
                    capturing = true
                } label: {
                    Label("Snap a Receipt", systemImage: "camera.fill")
                }
                .buttonStyle(PrimaryButtonStyle())
            }
        }
        .sheet(isPresented: $capturing) {
            FuelReceiptCaptureSheet(onSaved: { Task { await load() } })
                .sheetChrome()
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let api = model.api else { return }
        errorMessage = nil
        do {
            let list: FuelReceiptWeekList = try await api.get("/api/fuel-receipts")
            weeks = list.weeks
        } catch {
            errorMessage = model.handle(error)
        }
        loading = false
    }
}

/// Text built for one receipt or a whole week, the same emoji-tagged plain
/// style as a trip update — each platform builds its own copy; nothing
/// here is shared with the server.
enum FuelReceiptMessage {
    private static let day: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "M/d/yy"
        return formatter
    }()

    private static func money(_ value: Double) -> String { String(format: "$%.2f", value) }
    private static func perGallon(_ value: Double?) -> String { value.map { String(format: "$%.3f", $0) } ?? "—" }

    static func single(_ receipt: FuelReceiptSummary) -> String {
        var lines = ["Fuel Receipt ⛽️", day.string(from: receipt.purchasedAt)]
        if let station = receipt.stationName, !station.isEmpty { lines.append(station) }
        if let address = receipt.stationAddress, !address.isEmpty { lines.append(address) }
        if let invoice = receipt.invoiceNumber, !invoice.isEmpty { lines.append("Invoice #: \(invoice)") }
        if let fuelType = receipt.fuelType, !fuelType.isEmpty { lines.append("Fuel: \(fuelType)") }
        lines.append("Gallons: \(String(format: "%.3f", receipt.gallons))")
        lines.append("Total: \(money(receipt.totalAmount))")
        lines.append("Per gallon: \(perGallon(receipt.pricePerGallon))")
        return lines.joined(separator: "\n")
    }

    static func weekly(_ week: FuelReceiptWeek) -> String {
        guard let start = isoDate(week.weekStart), let end = isoDate(week.weekEnd) else {
            return "Weekly Fuel ⛽️"
        }
        var lines = ["Weekly Fuel ⛽️", "\(day.string(from: start)) – \(day.string(from: end))"]
        lines.append("Receipts: \(week.receipts.count)")
        lines.append("Gallons: \(String(format: "%.3f", week.totalGallons))")
        lines.append("Total: \(money(week.totalAmount))")
        lines.append("Avg per gallon: \(perGallon(week.averagePricePerGallon))")
        return lines.joined(separator: "\n")
    }

    /// Parsed in the device's own time zone, like `Format`'s own ISO-date
    /// parsing — the date is a plain calendar day with no time zone of its
    /// own, so this and the formatters that display it must agree, not pin
    /// to UTC, or the day can shift by one.
    fileprivate static func isoDate(_ text: String) -> Date? {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.locale = Locale(identifier: "en_US_POSIX")
        return formatter.date(from: text)
    }
}

/// One week: the Monday-through-Sunday total up top, then every receipt
/// that made it up, newest first.
private struct FuelReceiptWeekCard: View {
    @EnvironmentObject private var model: AppModel
    let week: FuelReceiptWeek
    let onChanged: () async -> Void

    @State private var editing: FuelReceiptSummary?
    @State private var texting = false
    @State private var textAttachments: [(data: Data, fileName: String)] = []
    @State private var preparingText = false

    private var dateRange: String {
        guard let start = FuelReceiptMessage.isoDate(week.weekStart), let end = FuelReceiptMessage.isoDate(week.weekEnd) else {
            return week.weekStart
        }
        return "\(Self.shortDay.string(from: start)) – \(Self.shortDay.string(from: end))"
    }

    private static let shortDay: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MMM d"
        return formatter
    }()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionTitle(text: dateRange)
            Card {
                HStack(alignment: .top, spacing: 8) {
                    FactCell(label: "Gallons", value: String(format: "%.1f", week.totalGallons))
                    FactCell(label: "Total", value: String(format: "$%.2f", week.totalAmount))
                    FactCell(label: "Per Gal", value: week.averagePricePerGallon.map { String(format: "$%.3f", $0) } ?? "—")
                }

                Divider()

                ForEach(week.receipts) { receipt in
                    Button { editing = receipt } label: {
                        FuelReceiptRow(receipt: receipt)
                    }
                    .buttonStyle(.plain)
                }

                if MessageComposer.isAvailable {
                    Button {
                        Task { await openWeeklyText() }
                    } label: {
                        Label(preparingText ? "Getting the photos…" : "Text This Week", systemImage: "message.fill")
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(preparingText)
                }
            }
        }
        .sheet(item: $editing) { receipt in
            FuelReceiptDetailSheet(
                receipt: receipt,
                onChanged: { Task { await onChanged() } }
            )
            .sheetChrome()
        }
        .sheet(isPresented: $texting) {
            MessageComposer(body: FuelReceiptMessage.weekly(week), attachments: textAttachments)
                .ignoresSafeArea()
        }
    }

    /// Fetch every receipt's photo for the week, then hand the summary and
    /// the photos to the phone's own Messages app.
    private func openWeeklyText() async {
        guard let api = model.api else { return }
        preparingText = true
        defer { preparingText = false }
        var ready: [(data: Data, fileName: String)] = []
        for receipt in week.receipts {
            if let data = try? await api.data("/api/fuel-receipts/\(receipt.id)/file", query: ["v": receipt.photoVersion ?? ""]) {
                ready.append((data, receiptFileName(receipt.id, data)))
            }
        }
        textAttachments = ready
        texting = true
    }
}

private struct FuelReceiptRow: View {
    let receipt: FuelReceiptSummary

    private static let day: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "EEE, MMM d"
        return formatter
    }()

    var body: some View {
        HStack(spacing: 12) {
            FuelReceiptImage(receiptId: receipt.id, version: receipt.photoVersion ?? "")
                .frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Brand.line))

            VStack(alignment: .leading, spacing: 2) {
                Text((receipt.stationName?.isEmpty == false ? receipt.stationName : nil) ?? "Fuel receipt")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(Brand.navy)
                Text("\(Self.day.string(from: receipt.purchasedAt)) · \(String(format: "%.3f gal", receipt.gallons))")
                    .font(.caption)
                    .foregroundColor(Brand.muted)
                if let advice = receipt.retakeAdvice {
                    Label(advice, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(Brand.warn)
                }
            }
            Spacer(minLength: 0)
            Text(String(format: "$%.2f", receipt.totalAmount))
                .font(.subheadline.weight(.bold))
                .foregroundColor(Brand.navy)
            Image(systemName: "chevron.right")
                .font(.caption.weight(.bold))
                .foregroundColor(Brand.muted.opacity(0.6))
        }
        .padding(.vertical, 4)
    }
}

/// A receipt photo stored on the server, loaded with the signed-in session.
/// Kept separate from `ServerImage`, which is hardcoded to the documents
/// endpoint.
struct FuelReceiptImage: View {
    @EnvironmentObject private var model: AppModel
    let receiptId: String
    /// Changes when the photo is replaced (a retake), so it loads afresh.
    var version = ""

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        ZStack {
            Brand.mist
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else if failed {
                Image(systemName: "fuelpump.fill").foregroundColor(Brand.muted)
            } else {
                ProgressView()
            }
        }
        .task(id: "\(receiptId)-\(version)") {
            guard let api = model.api else { return }
            if let data = try? await api.data("/api/fuel-receipts/\(receiptId)/file", query: version.isEmpty ? [:] : ["v": version]),
               let loaded = UIImage(data: data) {
                image = loaded
            } else {
                failed = true
            }
        }
    }
}

// MARK: - Capture and confirm

/// Snap a photo, let the server suggest the numbers, then confirm or fix
/// them before anything is saved — the same "suggest, confirm" rule the
/// container/chassis scanner follows.
/// The station and the receipt's reference details as the capture and edit
/// forms hold them. Blank text means "none".
struct FuelReceiptDetailsDraft {
    var stationName = ""
    var stationAddress = ""
    var invoiceNumber = ""
    var fuelType = ""
    var cardLast4 = ""
    var authCode = ""

    init() {}

    init(_ receipt: FuelReceiptSummary) {
        stationName = receipt.stationName ?? ""
        stationAddress = receipt.stationAddress ?? ""
        invoiceNumber = receipt.invoiceNumber ?? ""
        fuelType = receipt.fuelType ?? ""
        cardLast4 = receipt.cardLast4 ?? ""
        authCode = receipt.authCode ?? ""
    }

    /// Take what the receipt read. With `onlyBlanks`, a field the driver has
    /// already filled is left alone, so reading the photo again never
    /// overwrites a correction.
    mutating func apply(_ extraction: FuelReceiptExtraction, onlyBlanks: Bool) {
        func take(_ field: inout String, _ value: String?) {
            guard let value, !value.isEmpty else { return }
            if onlyBlanks && !field.trimmingCharacters(in: .whitespaces).isEmpty { return }
            field = value
        }
        take(&stationName, extraction.stationName)
        take(&stationAddress, extraction.stationAddress)
        take(&invoiceNumber, extraction.invoiceNumber)
        take(&fuelType, extraction.fuelType)
        take(&cardLast4, extraction.cardLast4)
        take(&authCode, extraction.authCode)
    }

    /// The only field with a fixed shape: blank, or exactly four digits.
    var cardLast4IsValid: Bool {
        let digits = cardLast4.trimmingCharacters(in: .whitespaces)
        return digits.isEmpty || (digits.count == 4 && digits.allSatisfy(\.isNumber))
    }

    static func trimmed(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Station name and address, at the top of both receipt forms.
struct FuelReceiptStationFields: View {
    @Binding var draft: FuelReceiptDetailsDraft

    var body: some View {
        FieldLabel(text: "Station (optional)")
        FieldBox { TextField("Station name", text: $draft.stationName) }

        FieldLabel(text: "Address (optional)")
        FieldBox {
            TextField("Street, city, state", text: $draft.stationAddress, axis: .vertical)
                .lineLimit(1...3)
        }
    }
}

/// Invoice number, fuel type, card and authorization code, below the
/// amounts on both receipt forms.
struct FuelReceiptReferenceFields: View {
    @Binding var draft: FuelReceiptDetailsDraft

    var body: some View {
        SectionTitle(text: "Receipt details")

        FieldLabel(text: "Invoice #")
        FieldBox {
            TextField("Invoice number", text: $draft.invoiceNumber)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
        }

        FieldLabel(text: "Fuel type")
        FieldBox { TextField("Diesel", text: $draft.fuelType) }

        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 16) {
                FieldLabel(text: "Card last 4")
                FieldBox(problem: !draft.cardLast4IsValid) {
                    TextField("0000", text: $draft.cardLast4)
                        .keyboardType(.numberPad)
                }
            }
            VStack(alignment: .leading, spacing: 16) {
                FieldLabel(text: "Auth code")
                FieldBox {
                    TextField("Approval code", text: $draft.authCode)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                }
            }
        }
    }
}

struct FuelReceiptCaptureSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let onSaved: () -> Void

    @State private var image: UIImage?
    /// The phone's document scanner cut the receipt out already.
    @State private var cropped = false
    @State private var showingCamera = true
    @State private var extracting = false
    @State private var rawText: String?

    @State private var purchasedAt = Date()
    @State private var details = FuelReceiptDetailsDraft()
    @State private var gallonsText = ""
    @State private var totalText = ""
    @State private var notes = ""
    @State private var saving = false
    @State private var errorMessage: String?

    private var gallons: Double? { Double(gallonsText) }
    private var totalAmount: Double? { Double(totalText) }
    private var pricePerGallon: Double? {
        guard let gallons, gallons > 0, let totalAmount else { return nil }
        return totalAmount / gallons
    }
    private var canSave: Bool {
        guard let gallons, gallons > 0, let totalAmount, totalAmount > 0 else { return false }
        return image != nil && details.cardLast4IsValid
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }

                    if let image {
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                            .frame(maxHeight: 220)
                            .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous).stroke(Brand.line))

                        if extracting {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text("Reading the receipt…").font(.footnote).foregroundColor(Brand.muted)
                            }
                        }

                        FieldLabel(text: "Date")
                        FieldBox {
                            DatePicker("Date", selection: $purchasedAt, displayedComponents: [.date, .hourAndMinute])
                                .labelsHidden()
                        }

                        FuelReceiptStationFields(draft: $details)

                        FieldLabel(text: "Gallons")
                        FieldBox {
                            TextField("0.000", text: $gallonsText)
                                .keyboardType(.decimalPad)
                        }

                        FieldLabel(text: "Total paid")
                        FieldBox {
                            TextField("0.00", text: $totalText)
                                .keyboardType(.decimalPad)
                        }

                        if let pricePerGallon {
                            Text("That's \(String(format: "$%.3f", pricePerGallon)) a gallon.")
                                .font(.footnote)
                                .foregroundColor(Brand.muted)
                        }

                        FuelReceiptReferenceFields(draft: $details)

                        FieldLabel(text: "Notes (optional)")
                        FieldBox {
                            TextField("Anything worth remembering", text: $notes, axis: .vertical)
                                .lineLimit(2...4)
                        }

                        Button("Retake Photo") { retake() }
                            .buttonStyle(SecondaryButtonStyle())
                    }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .screenBackground()
            .navigationTitle("Fuel Receipt")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if image != nil {
                    BottomBar {
                        Button(saving ? "Saving…" : "Save Receipt") { Task { await save() } }
                            .buttonStyle(PrimaryButtonStyle())
                            .disabled(saving || extracting || !canSave)
                    }
                }
            }
            .fullScreenCover(isPresented: $showingCamera, onDismiss: handleCameraDismiss) {
                // The same scanner paperwork uses: finds the receipt, squares it up.
                DocumentScanCapture { pages, scanned in
                    guard let captured = pages.first else { return }
                    image = captured
                    cropped = scanned
                    Task { await extract(captured) }
                }
                .ignoresSafeArea()
            }
        }
    }

    /// No photo means nothing to confirm — close the whole sheet instead of
    /// leaving an empty form behind.
    private func handleCameraDismiss() {
        if image == nil { dismiss() }
    }

    private func retake() {
        image = nil
        rawText = nil
        details = FuelReceiptDetailsDraft()
        showingCamera = true
    }

    private struct ExtractPayload: Encodable {
        let dataUrl: String
        let cropped: Bool
    }

    private func extract(_ image: UIImage) async {
        guard let api = model.api, let dataUrl = image.jpegDataUrl(maxDimension: 3200, quality: 0.9) else { return }
        extracting = true
        errorMessage = nil
        defer { extracting = false }
        do {
            let result: FuelReceiptExtractionEnvelope = try await api.post("/api/fuel-receipts/extract", body: ExtractPayload(dataUrl: dataUrl, cropped: cropped), patient: true)
            let extraction = result.extraction
            rawText = extraction.rawText
            if let gallons = extraction.gallons { gallonsText = String(format: "%.3f", gallons) }
            if let totalAmount = extraction.totalAmount { totalText = String(format: "%.2f", totalAmount) }
            if let printed = extraction.printedMoment(fallback: purchasedAt) { purchasedAt = printed }
            details.apply(extraction, onlyBlanks: false)
        } catch {
            // A failed read is not fatal — the driver can still type the
            // numbers straight off the receipt in front of them.
            errorMessage = model.handle(error)
        }
    }

    private struct SavePayload: Encodable {
        let dataUrl: String
        let purchasedAt: String
        let gallons: Double
        let totalAmount: Double
        let stationName: String
        let stationAddress: String
        let invoiceNumber: String
        let fuelType: String
        let cardLast4: String
        let authCode: String
        let notes: String
        let ocrText: String?
        let cropped: Bool
    }

    private func save() async {
        guard let api = model.api, let image, let dataUrl = image.jpegDataUrl(maxDimension: 3200, quality: 0.9),
              let gallons, let totalAmount
        else { return }
        saving = true
        errorMessage = nil
        defer { saving = false }

        // Blank fields go up as "", which the server stores as "none".
        let payload = SavePayload(
            dataUrl: dataUrl,
            purchasedAt: ISO8601DateFormatter().string(from: purchasedAt),
            gallons: gallons,
            totalAmount: totalAmount,
            stationName: FuelReceiptDetailsDraft.trimmed(details.stationName),
            stationAddress: FuelReceiptDetailsDraft.trimmed(details.stationAddress),
            invoiceNumber: FuelReceiptDetailsDraft.trimmed(details.invoiceNumber),
            fuelType: FuelReceiptDetailsDraft.trimmed(details.fuelType),
            cardLast4: FuelReceiptDetailsDraft.trimmed(details.cardLast4),
            authCode: FuelReceiptDetailsDraft.trimmed(details.authCode),
            notes: FuelReceiptDetailsDraft.trimmed(notes),
            ocrText: rawText,
            cropped: cropped
        )

        do {
            let _: FuelReceiptEnvelope = try await api.post("/api/fuel-receipts", body: payload, patient: true)
            onSaved()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

// MARK: - Detail, edit and single-receipt text

/// Fix a misread amount, remove a receipt, or text this one receipt on its
/// own.
private struct FuelReceiptDetailSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let receipt: FuelReceiptSummary
    let onChanged: () -> Void

    @State private var purchasedAt: Date
    @State private var details: FuelReceiptDetailsDraft
    @State private var gallonsText: String
    @State private var totalText: String
    @State private var notes: String
    @State private var saving = false
    @State private var deleting = false
    @State private var confirmingDelete = false
    @State private var errorMessage: String?
    @State private var texting = false
    @State private var textAttachment: (data: Data, fileName: String)?
    @State private var preparingText = false
    @State private var rereading = false
    @State private var retaking = false
    @State private var savingPhoto = false
    @State private var photoVersion: String
    @State private var retakeAdvice: String?
    @State private var viewingPhoto = false

    init(receipt: FuelReceiptSummary, onChanged: @escaping () -> Void) {
        self.receipt = receipt
        self.onChanged = onChanged
        _purchasedAt = State(initialValue: receipt.purchasedAt)
        _details = State(initialValue: FuelReceiptDetailsDraft(receipt))
        _gallonsText = State(initialValue: String(format: "%.3f", receipt.gallons))
        _totalText = State(initialValue: String(format: "%.2f", receipt.totalAmount))
        _notes = State(initialValue: receipt.notes ?? "")
        _photoVersion = State(initialValue: receipt.photoVersion ?? "")
        _retakeAdvice = State(initialValue: receipt.retakeAdvice)
    }

    private var gallons: Double? { Double(gallonsText) }
    private var totalAmount: Double? { Double(totalText) }
    private var pricePerGallon: Double? {
        guard let gallons, gallons > 0, let totalAmount else { return nil }
        return totalAmount / gallons
    }
    private var canSave: Bool {
        guard let gallons, gallons > 0, let totalAmount, totalAmount > 0 else { return false }
        return details.cardLast4IsValid
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }

                    Button {
                        viewingPhoto = true
                    } label: {
                        FuelReceiptImage(receiptId: receipt.id, version: photoVersion)
                            .frame(maxWidth: .infinity, minHeight: 180, maxHeight: 220)
                            .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous).stroke(Brand.line))
                            .overlay(alignment: .bottomTrailing) {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.caption.weight(.bold))
                                    .foregroundColor(.white)
                                    .padding(7)
                                    .background(Circle().fill(Color.black.opacity(0.55)))
                                    .padding(8)
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Receipt photo")
                    .accessibilityHint("Opens it full screen.")

                    if let retakeAdvice {
                        Label(retakeAdvice, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(Brand.warn)
                    }
                    Button {
                        retaking = true
                    } label: {
                        Label(savingPhoto ? "Cleaning Up…" : "Retake Photo", systemImage: "camera.fill")
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(savingPhoto)

                    // For a receipt saved before these fields existed, or one
                    // read badly the first time: fills only what is blank.
                    Button {
                        Task { await reread() }
                    } label: {
                        Label(rereading ? "Reading the receipt…" : "Fill Blanks from Photo", systemImage: "doc.text.viewfinder")
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(rereading)

                    FieldLabel(text: "Date")
                    FieldBox {
                        DatePicker("Date", selection: $purchasedAt, displayedComponents: [.date, .hourAndMinute])
                            .labelsHidden()
                    }

                    FuelReceiptStationFields(draft: $details)

                    FieldLabel(text: "Gallons")
                    FieldBox {
                        TextField("0.000", text: $gallonsText)
                            .keyboardType(.decimalPad)
                    }

                    FieldLabel(text: "Total paid")
                    FieldBox {
                        TextField("0.00", text: $totalText)
                            .keyboardType(.decimalPad)
                    }

                    if let pricePerGallon {
                        Text("That's \(String(format: "$%.3f", pricePerGallon)) a gallon.")
                            .font(.footnote)
                            .foregroundColor(Brand.muted)
                    }

                    FuelReceiptReferenceFields(draft: $details)

                    FieldLabel(text: "Notes (optional)")
                    FieldBox {
                        TextField("Anything worth remembering", text: $notes, axis: .vertical)
                            .lineLimit(2...4)
                    }

                    Button(saving ? "Saving…" : "Save Changes") { Task { await save() } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(saving || !canSave)

                    if MessageComposer.isAvailable {
                        Button {
                            Task { await openText() }
                        } label: {
                            Label(preparingText ? "Getting the photo…" : "Send as a Text", systemImage: "message.fill")
                                .frame(maxWidth: .infinity, minHeight: 48)
                        }
                        .buttonStyle(SecondaryButtonStyle())
                        .disabled(preparingText)
                    }

                    Button(deleting ? "Removing…" : "Remove Receipt", role: .destructive) {
                        confirmingDelete = true
                    }
                    .buttonStyle(DangerTextButtonStyle())
                    .disabled(deleting)
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .screenBackground()
            .navigationTitle("Fuel Receipt")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .fullScreenCover(isPresented: $viewingPhoto) {
                FuelReceiptPhotoViewer(
                    receiptId: receipt.id,
                    version: photoVersion,
                    title: (receipt.stationName?.isEmpty == false ? receipt.stationName : nil) ?? "Fuel Receipt"
                )
                .environmentObject(model)
            }
            .fullScreenCover(isPresented: $retaking) {
                DocumentScanCapture { pages, cropped in
                    if let page = pages.first { Task { await replacePhoto(page, cropped: cropped) } }
                }
                .ignoresSafeArea()
            }
            .sheet(isPresented: $texting) {
                MessageComposer(body: FuelReceiptMessage.single(receipt), attachments: textAttachment.map { [$0] } ?? [])
                    .ignoresSafeArea()
            }
            .confirmPrompt(
                "Remove this receipt?",
                message: "This takes it out of the week's total. It cannot be undone.",
                isPresented: $confirmingDelete,
                cancelLabel: "Keep",
                actions: [.destructive("Remove") { Task { await delete() } }]
            )
        }
    }

    private struct PhotoPayload: Encodable {
        let dataUrl: String
        let cropped: Bool
    }

    /// A new photo for this receipt; the amounts it holds stay as they are.
    private func replacePhoto(_ image: UIImage, cropped: Bool) async {
        guard let api = model.api, let dataUrl = image.jpegDataUrl(maxDimension: 3200, quality: 0.9) else { return }
        savingPhoto = true
        errorMessage = nil
        defer { savingPhoto = false }
        do {
            let result: FuelReceiptEnvelope = try await api.post(
                "/api/fuel-receipts/\(receipt.id)/photo",
                body: PhotoPayload(dataUrl: dataUrl, cropped: cropped),
                patient: true
            )
            photoVersion = result.receipt.photoVersion ?? UUID().uuidString
            retakeAdvice = result.receipt.retakeAdvice
            textAttachment = nil
            onChanged()
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func openText() async {
        guard let api = model.api else { return }
        preparingText = true
        defer { preparingText = false }
        if let data = try? await api.data("/api/fuel-receipts/\(receipt.id)/file", query: ["v": photoVersion]) {
            textAttachment = (data, receiptFileName(receipt.id, data))
        }
        texting = true
    }

    /// Every text field is sent, blank as "", so clearing a field in the
    /// form clears it on the receipt (a missing key would leave it as it was).
    private struct UpdatePayload: Encodable {
        let purchasedAt: String
        let gallons: Double
        let totalAmount: Double
        let stationName: String
        let stationAddress: String
        let invoiceNumber: String
        let fuelType: String
        let cardLast4: String
        let authCode: String
        let notes: String
    }

    private struct RereadPayload: Encodable {}

    private func reread() async {
        guard let api = model.api else { return }
        rereading = true
        errorMessage = nil
        defer { rereading = false }
        do {
            // Reading a photo can take a while, so this goes the patient way.
            let result: FuelReceiptExtractionEnvelope = try await api.post(
                "/api/fuel-receipts/\(receipt.id)/extract",
                body: RereadPayload(),
                patient: true
            )
            details.apply(result.extraction, onlyBlanks: true)
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func save() async {
        guard let api = model.api, let gallons, let totalAmount else { return }
        saving = true
        errorMessage = nil
        defer { saving = false }

        let payload = UpdatePayload(
            purchasedAt: ISO8601DateFormatter().string(from: purchasedAt),
            gallons: gallons,
            totalAmount: totalAmount,
            stationName: FuelReceiptDetailsDraft.trimmed(details.stationName),
            stationAddress: FuelReceiptDetailsDraft.trimmed(details.stationAddress),
            invoiceNumber: FuelReceiptDetailsDraft.trimmed(details.invoiceNumber),
            fuelType: FuelReceiptDetailsDraft.trimmed(details.fuelType),
            cardLast4: FuelReceiptDetailsDraft.trimmed(details.cardLast4),
            authCode: FuelReceiptDetailsDraft.trimmed(details.authCode),
            notes: FuelReceiptDetailsDraft.trimmed(notes)
        )

        do {
            let _: FuelReceiptEnvelope = try await api.patch("/api/fuel-receipts/\(receipt.id)", body: payload)
            onChanged()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func delete() async {
        guard let api = model.api else { return }
        deleting = true
        errorMessage = nil
        defer { deleting = false }
        do {
            let _: OkResult = try await api.delete("/api/fuel-receipts/\(receipt.id)")
            onChanged()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

/// A receipt photo's file name for a text, with the extension its bytes call
/// for: cleaned receipts are PNG pages, older or uncleaned ones JPEG.
func receiptFileName(_ id: String, _ data: Data) -> String {
    let isPNG = data.starts(with: [0x89, 0x50, 0x4E, 0x47])
    return "receipt-\(id.prefix(8)).\(isPNG ? "png" : "jpg")"
}

/// A receipt's photo full screen: pinch to zoom, share it on.
private struct FuelReceiptPhotoViewer: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let receiptId: String
    let version: String
    let title: String

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if let image {
                    ZoomablePhoto(image: image)
                } else if failed {
                    Text("This photo could not be loaded.").foregroundColor(.white)
                } else {
                    ProgressView().tint(.white)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarBackground(Color.black, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    if let image {
                        ShareLink(item: Image(uiImage: image), preview: SharePreview(title, image: Image(uiImage: image))) {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }
                }
            }
        }
        .task {
            guard image == nil, let api = model.api else { return }
            if let data = try? await api.data("/api/fuel-receipts/\(receiptId)/file", query: version.isEmpty ? [:] : ["v": version]),
               let loaded = UIImage(data: data) {
                image = loaded
            } else {
                failed = true
            }
        }
    }
}

import SwiftUI

/// Record a trip the driver ran without the app — forgot to log it live, or
/// it happened before they started using it — with the real equipment and
/// stops entered up front. Mirrors POST /api/trips/manual, which writes the
/// trip straight to its finished state (the same pool/chassis end-state a
/// live pickup-then-drop-off would leave) and syncs the driver's time card
/// for the dates it covers, so history reads the same either way. A swap
/// records the empty in and the load out together (POST /api/trips/manual-swap).
struct ManualTripEntrySheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    /// When opened from a trip-history gap, the gap this trip should close.
    var gap: TripGap?
    /// CONTAINER, or BOBTAIL when the driver said the gap was a bobtail.
    var startKind = "CONTAINER"
    let onSaved: (String) -> Void

    @State private var kind = "CONTAINER"
    @State private var containerNumber = ""
    @State private var containerType: String?
    @State private var equipmentType: String?
    @State private var chassisNumber = ""
    @State private var isLoaded = false
    @State private var sealNumber = ""
    @State private var originId: String?
    @State private var originName: String?
    @State private var destinationId: String?
    @State private var destinationName: String?
    @State private var customer = ""
    @State private var pickedUpAt = Date()
    @State private var droppedOffAt = Date()
    @State private var notes = ""
    /// Swap only: the empty dropped, and the stop and time of the swap. The
    /// fields above then describe the load picked up there.
    @State private var emptyNumber = ""
    @State private var emptyType: String?
    @State private var emptySize: String?
    @State private var emptyChassis = ""
    @State private var swapId: String?
    @State private var swapName: String?
    @State private var swappedAt = Date()
    @State private var pickingOrigin = false
    @State private var pickingDestination = false
    @State private var pickingSwap = false
    @State private var saving = false
    @State private var errorMessage: String?


    private var isBareChassis: Bool { kind == "BARE_CHASSIS" }
    private var isSwap: Bool { kind == "SWAP" }
    private var isBobtail: Bool { kind == "BOBTAIL" }
    private var check: Marking.ContainerCheck { Marking.checkContainer(containerNumber) }
    private var chassisOk: Bool { Self.chassisOk(chassisNumber) }
    private var timesInOrder: Bool {
        isSwap ? pickedUpAt <= swappedAt && swappedAt <= droppedOffAt : droppedOffAt >= pickedUpAt
    }

    private static func chassisOk(_ number: String) -> Bool { number.isEmpty || Marking.isCompleteChassis(number) }

    private var canSave: Bool {
        guard originId != nil, destinationId != nil, timesInOrder else { return false }
        if isBobtail { return true }
        if isBareChassis { return Marking.isCompleteChassis(chassisNumber) }
        let loadOk = check.structureValid && containerType != nil && equipmentType != nil && chassisOk
        guard isSwap else { return loadOk }
        return loadOk && swapId != nil
            && Marking.checkContainer(emptyNumber).structureValid && emptyType != nil && emptySize != nil
            && Self.chassisOk(emptyChassis)
            && !sealNumber.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }
                    if let gap {
                        Banner(kind: .info, message: "This records the \(isBobtail ? "bobtail" : "trip") missing between \(gap.fromName) and \(gap.toName).")
                    }

                    FieldLabel(text: "What moved?")
                    SegmentChoice(
                        options: [("CONTAINER", "Container"), ("BARE_CHASSIS", "Chassis"), ("SWAP", "Swap"), ("BOBTAIL", "Bobtail")],
                        selected: kind
                    ) { kind = $0 }

                    if isSwap {
                        swapFields
                    } else if isBobtail {
                        // The tractor alone: where from, where to, and when.
                        stopField(title: "Left from", name: originName, placeholder: "Where did you leave from?") { pickingOrigin = true }
                        stopField(title: "Drove to", name: destinationName, placeholder: "Where did you go?") { pickingDestination = true }
                        timeField("Left", $pickedUpAt)
                        timeField("Arrived", $droppedOffAt)
                    } else {
                        if !isBareChassis {
                            containerFields(number: $containerNumber, line: $containerType, size: $equipmentType)
                            loadChoice
                        }
                        chassisField(title: isBareChassis ? "Chassis number" : "Chassis number (optional)", number: $chassisNumber)

                        stopField(title: "Origin", name: originName, placeholder: "Where did it start?") { pickingOrigin = true }
                        stopField(title: "Destination", name: destinationName, placeholder: "Where did it end?") { pickingDestination = true }

                        timeField("Picked up", $pickedUpAt)
                        timeField("Dropped off", $droppedOffAt)
                    }
                    if !timesInOrder {
                        Text(isSwap ? "Times should run: empty picked up, swap, load dropped off." : isBobtail ? "Arrival should be after leaving." : "Drop-off should be after pickup.")
                            .font(.footnote)
                            .foregroundColor(Brand.danger)
                    }

                    if !isBobtail {
                        FieldLabel(text: "Customer (optional)")
                        FieldBox {
                            TextField("Customer", text: $customer)
                        }
                    }

                    FieldLabel(text: "Notes (optional)")
                    FieldBox {
                        TextField("What happened", text: $notes, axis: .vertical)
                            .lineLimit(3...6)
                    }

                    Button(saving ? "Saving…" : (isSwap ? "Save Swap" : isBobtail ? "Save Bobtail" : "Save Trip")) { Task { await save() } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(saving || !canSave)
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .screenBackground()
            .navigationTitle("Record a Trip")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .sheet(isPresented: $pickingOrigin) {
                LocationPickerSheet(title: "Origin", selectedId: originId) { location, _ in
                    originId = location.id
                    originName = location.name
                }
                .sheetChrome()
            }
            .sheet(isPresented: $pickingDestination) {
                LocationPickerSheet(title: "Destination", selectedId: destinationId, excludeId: isSwap ? swapId : originId) { location, _ in
                    destinationId = location.id
                    destinationName = location.name
                }
                .sheetChrome()
            }
            .sheet(isPresented: $pickingSwap) {
                LocationPickerSheet(title: "Swap at", selectedId: swapId, excludeId: originId) { location, _ in
                    swapId = location.id
                    swapName = location.name
                }
                .sheetChrome()
            }
            .onAppear(perform: prefillFromGap)
        }
    }

    /// Empty dropped, then the swap stop, then the load picked up there.
    @ViewBuilder
    private var swapFields: some View {
        SectionTitle(text: "Empty dropped")
        containerFields(number: $emptyNumber, line: $emptyType, size: $emptySize)
        chassisField(title: "Chassis number (optional)", number: $emptyChassis)
        stopField(title: "Empty came from", name: originName, placeholder: "Where did you get the empty?") { pickingOrigin = true }
        timeField("Left there", $pickedUpAt)

        SectionTitle(text: "Swap")
        stopField(title: "Swap at", name: swapName, placeholder: "Which customer?") { pickingSwap = true }
        timeField("Swapped", $swappedAt)

        SectionTitle(text: "Load picked up")
        containerFields(number: $containerNumber, line: $containerType, size: $equipmentType)
        sealField
        chassisField(title: "Chassis number (optional)", number: $chassisNumber)
        stopField(title: "Load went to", name: destinationName, placeholder: "Where did the load go?") { pickingDestination = true }
        timeField("Dropped off", $droppedOffAt)
    }

    @ViewBuilder
    private func containerFields(number: Binding<String>, line: Binding<String?>, size: Binding<String?>) -> some View {
        let check = Marking.checkContainer(number.wrappedValue)
        FieldLabel(text: "Container number")
        MarkingField(
            placeholder: "MSCU4521894",
            text: Binding(get: { number.wrappedValue }, set: { number.wrappedValue = Marking.maskContainer($0) }),
            state: number.wrappedValue.count >= 11 ? (check.valid ? .ok : .problem) : .idle
        )
        if number.wrappedValue.count >= 11 {
            if let problem = check.problem {
                Text(problem).font(.footnote).foregroundColor(Brand.danger)
            }
            if let note = check.note {
                Text(note).font(.footnote).foregroundColor(Brand.warn)
            }
        } else {
            Text("Four letters and seven digits, as painted on the box.")
                .font(.footnote)
                .foregroundColor(Brand.muted)
        }

        FieldLabel(text: "Line")
        ForEach(EquipmentChoices.lines, id: \.value) { choice in
            OptionRow(symbol: "shippingbox.fill", title: choice.label, selected: line.wrappedValue == choice.value) {
                line.wrappedValue = choice.value
            }
        }

        FieldLabel(text: "Size")
        ForEach(EquipmentChoices.sizes, id: \.value) { choice in
            OptionRow(symbol: "ruler.fill", title: choice.label, selected: size.wrappedValue == choice.value) {
                size.wrappedValue = choice.value
            }
        }
    }

    @ViewBuilder
    private var loadChoice: some View {
        FieldLabel(text: "Empty or loaded?")
        SegmentChoice(options: [(false, "Empty"), (true, "Load")], selected: isLoaded) { isLoaded = $0 }
        if isLoaded { sealField }
    }

    @ViewBuilder
    private var sealField: some View {
        FieldLabel(text: "Seal number")
        FieldBox {
            TextField("Seal number", text: $sealNumber)
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
        }
    }

    @ViewBuilder
    private func chassisField(title: String, number: Binding<String>) -> some View {
        let ok = Self.chassisOk(number.wrappedValue)
        FieldLabel(text: title)
        MarkingField(
            placeholder: "AIMZ481345",
            text: Binding(get: { number.wrappedValue }, set: { number.wrappedValue = Marking.maskChassis($0) }),
            state: number.wrappedValue.isEmpty ? .idle : (ok ? .ok : .problem)
        )
        if !ok {
            Text("A chassis number is four letters then six digits.")
                .font(.footnote)
                .foregroundColor(Brand.danger)
        }
    }

    @ViewBuilder
    private func timeField(_ title: String, _ date: Binding<Date>) -> some View {
        FieldLabel(text: title)
        FieldBox {
            DatePicker(title, selection: date, displayedComponents: [.date, .hourAndMinute])
                .labelsHidden()
        }
    }

    @ViewBuilder
    private func stopField(title: String, name: String?, placeholder: String, action: @escaping () -> Void) -> some View {
        FieldLabel(text: title)
        Button(action: action) {
            HStack {
                Text(name ?? placeholder)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(name == nil ? Brand.muted : Brand.navy)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .foregroundColor(Brand.muted.opacity(0.6))
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 50)
            .background(Brand.paper)
            .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous)
                    .stroke(Brand.line, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    /// Suggests the gap's two stops as the trip's origin and destination —
    /// only when each is a real location, not just a name the trips showed —
    /// and, for a bobtail, its times from when one trip ended to the next.
    private func prefillFromGap() {
        guard originId == nil, destinationId == nil else { return }
        kind = startKind
        guard let gap else { return }
        if let id = gap.fromLocationId { originId = id; originName = gap.fromName }
        if let id = gap.toLocationId { destinationId = id; destinationName = gap.toName }
        if isBobtail, let endedAt = gap.endedAt, let resumedAt = gap.resumedAt, endedAt <= resumedAt {
            pickedUpAt = endedAt
            droppedOffAt = resumedAt
        }
    }

    private struct ManualTripPayload: Encodable {
        struct ResolvesGap: Encodable {
            let priorTripId: String
            let nextTripId: String
        }

        let kind: String
        let containerNumber: String?
        let containerType: String?
        let equipmentType: String?
        let chassisNumber: String?
        let isLoaded: Bool
        let sealNumber: String?
        let originLocationId: String
        let destinationLocationId: String
        let customer: String?
        let pickedUpAt: String
        let droppedOffAt: String
        let notes: String?
        let resolvesGap: ResolvesGap?
    }

    private struct ManualTripResult: Decodable {
        struct TripRef: Decodable { let id: String }
        let trip: TripRef
    }

    private struct ManualSwapPayload: Encodable {
        struct Empty: Encodable {
            let containerNumber: String
            let containerType: String?
            let equipmentType: String?
            let chassisNumber: String?
            let originLocationId: String
            let pickedUpAt: String
        }
        struct Load: Encodable {
            let containerNumber: String
            let containerType: String?
            let equipmentType: String?
            let chassisNumber: String?
            let sealNumber: String
            let destinationLocationId: String
            let droppedOffAt: String
        }

        let empty: Empty
        let load: Load
        let swapLocationId: String
        let swappedAt: String
        let customer: String?
        let notes: String?
        let resolvesGap: ManualTripPayload.ResolvesGap?
    }

    private struct ManualSwapResult: Decodable {
        struct TripRef: Decodable { let id: String }
        let load: TripRef
    }

    private func save() async {
        guard let api = model.api, let originId, let destinationId else { return }
        saving = true
        errorMessage = nil
        defer { saving = false }
        if isSwap {
            await saveSwap(api: api, originId: originId, destinationId: destinationId)
            return
        }

        let trimmedChassis = chassisNumber.trimmingCharacters(in: .whitespaces)
        let trimmedSeal = sealNumber.trimmingCharacters(in: .whitespaces)
        let trimmedCustomer = customer.trimmingCharacters(in: .whitespaces)
        let trimmedNotes = notes.trimmingCharacters(in: .whitespaces)

        let carriesBox = kind == "CONTAINER"
        let payload = ManualTripPayload(
            kind: kind,
            containerNumber: carriesBox ? containerNumber : nil,
            containerType: carriesBox ? containerType : nil,
            equipmentType: carriesBox ? equipmentType : nil,
            chassisNumber: isBobtail || trimmedChassis.isEmpty ? nil : trimmedChassis,
            isLoaded: carriesBox && isLoaded,
            sealNumber: (!carriesBox || !isLoaded || trimmedSeal.isEmpty) ? nil : trimmedSeal,
            originLocationId: originId,
            destinationLocationId: destinationId,
            customer: isBobtail || trimmedCustomer.isEmpty ? nil : trimmedCustomer,
            pickedUpAt: ISO8601DateFormatter().string(from: pickedUpAt),
            droppedOffAt: ISO8601DateFormatter().string(from: droppedOffAt),
            notes: trimmedNotes.isEmpty ? nil : trimmedNotes,
            resolvesGap: gap.map { ManualTripPayload.ResolvesGap(priorTripId: $0.priorTripId, nextTripId: $0.nextTripId) }
        )

        do {
            let result: ManualTripResult = try await api.post("/api/trips/manual", body: payload)
            onSaved(result.trip.id)
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func saveSwap(api: APIClient, originId: String, destinationId: String) async {
        guard let swapId else { return }
        func clean(_ text: String) -> String? {
            let trimmed = text.trimmingCharacters(in: .whitespaces)
            return trimmed.isEmpty ? nil : trimmed
        }
        let stamp = ISO8601DateFormatter()
        let payload = ManualSwapPayload(
            empty: .init(
                containerNumber: emptyNumber,
                containerType: emptyType,
                equipmentType: emptySize,
                chassisNumber: clean(emptyChassis),
                originLocationId: originId,
                pickedUpAt: stamp.string(from: pickedUpAt)
            ),
            load: .init(
                containerNumber: containerNumber,
                containerType: containerType,
                equipmentType: equipmentType,
                chassisNumber: clean(chassisNumber),
                sealNumber: clean(sealNumber) ?? "",
                destinationLocationId: destinationId,
                droppedOffAt: stamp.string(from: droppedOffAt)
            ),
            swapLocationId: swapId,
            swappedAt: stamp.string(from: swappedAt),
            customer: clean(customer),
            notes: clean(notes),
            resolvesGap: gap.map { ManualTripPayload.ResolvesGap(priorTripId: $0.priorTripId, nextTripId: $0.nextTripId) }
        )
        do {
            let result: ManualSwapResult = try await api.post("/api/trips/manual-swap", body: payload)
            onSaved(result.load.id)
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

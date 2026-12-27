import Metal
import UIKit

/// Says when something that was just changed is on the screen, counted from the start of the process like Venule does.
/// UIKit doesn't tell, but Metal does. So from the moment UIKit has handed over the change, a small dot is drawn with
/// Metal in every frame, until iOS says that one of them was seen. That is with the change or a frame later.
@MainActor
final class Probe: NSObject {
    static let shared = Probe()
    private let measures = ProcessInfo.processInfo.environment["VENULE_BENCH_SHOWN"] != nil
    private lazy var device = MTLCreateSystemDefaultDevice()!
    private lazy var queue = device.makeCommandQueue()!
    private let dot = CAMetalLayer()
    private var link: CADisplayLink?
    private var frames = 0

    /// Draws dots from now on, and reports the first that is seen.
    func shows(_ name: String) {
        guard measures else { return }
        mark("\(name) changed")
        DispatchQueue.main.async {
            CATransaction.flush()
            self.mark("\(name) drawn")
            self.dot.device = self.device
            self.dot.frame = CGRect(x: 0, y: 0, width: 8, height: 8)
            self.dot.drawableSize = CGSize(width: 8, height: 8)
            self.dot.zPosition = 1000
            UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows.first }.first?.layer.addSublayer(self.dot)
            CATransaction.flush()
            self.link = CADisplayLink(target: self, selector: #selector(self.draw))
            self.link?.add(to: .main, forMode: .common)
            self.draw()
        }
    }

    @objc private func draw() {
        frames += 1
        if frames > 60 { link?.invalidate(); dot.removeFromSuperlayer() }
        guard let drawable = dot.nextDrawable(), let commands = queue.makeCommandBuffer() else { return }
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = drawable.texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        pass.colorAttachments[0].clearColor = MTLClearColor(red: frames % 2 == 0 ? 1 : 0, green: 0, blue: 0, alpha: 1)
        commands.makeRenderCommandEncoder(descriptor: pass)?.endEncoding()
        let started = Self.started
        drawable.addPresentedHandler { @Sendable shown in
            if shown.presentedTime == 0 { return } // It never was.
            fputs("VENULE_BENCH_SHOWN \(Int((shown.presentedTime - started) * 1e6)) rows \(Self.memory)\n", stderr)
        }
        commands.present(drawable)
        commands.commit()
    }

    /// A phone that locks can't be measured.
    func stayAwake() { if measures { UIApplication.shared.isIdleTimerDisabled = true } }

    func mark(_ name: String) {
        if measures { fputs("VENULE_BENCH_MARK \(Int((CACurrentMediaTime() - Self.started) * 1e6)) \(name)\n", stderr) }
    }

    /// On the clock of `CACurrentMediaTime`.
    private static let started: Double = {
        var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride, wall = timeval()
        var query = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        sysctl(&query, 4, &info, &size, nil, 0)
        gettimeofday(&wall, nil)
        let start = info.kp_proc.p_starttime
        return CACurrentMediaTime() - Double(wall.tv_sec - start.tv_sec) - Double(wall.tv_usec - start.tv_usec) / 1e6
    }()

    nonisolated static var memory: UInt64 {
        var info = task_vm_info_data_t(), count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let got = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) } }
        return got == KERN_SUCCESS ? info.phys_footprint : 0
    }
}

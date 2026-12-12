import Foundation

/// A one-shot deadline for transports that may not cooperate with cancellation.
/// The first completion owns the continuation. A late host callback cannot commit a result.
package final class OperationDeadline<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Value, Error>?
  private var tasks: [Task<Void, Never>] = []
  private var ended = false
  package init() {}
  package func cancel() { finish(.failure(CancellationError())) }
  private func finish(_ result: Result<Value, Error>) {
    let pending = lock.withLock {
      () -> (CheckedContinuation<Value, Error>?, [Task<Void, Never>]) in
      guard !ended else { return (nil, []) }
      ended = true
      defer {
        continuation = nil
        tasks.removeAll()
      }
      return (continuation, tasks)
    }
    for task in pending.1 { task.cancel() }
    pending.0?.resume(with: result)
  }
  package func run(
    for duration: Duration, timeoutError: any Error,
    operation: @escaping @Sendable () async throws -> Value
  ) async throws -> Value {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Value, Error>) in
        lock.withLock {
          guard !ended else {
            reply.resume(throwing: CancellationError())
            return
          }
          continuation = reply
          tasks = [
            Task { [weak self] in
              do {
                try Task.checkCancellation()
                let value = try await operation()
                self?.finish(.success(value))
              } catch { self?.finish(.failure(error)) }
            },
            Task { [weak self] in
              do { try await Task.sleep(for: duration) } catch { return }
              self?.finish(.failure(timeoutError))
            },
          ]
        }
      }
    } onCancel: {
      self.cancel()
    }
  }
}

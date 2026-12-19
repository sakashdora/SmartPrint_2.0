// Lightweight circuit breaker and concurrency bulkhead for external dependencies (Razorpay, Resend, S3/R2, processor).
export class CircuitBreaker {
  constructor({ name, failureThreshold = 5, cooldownMs = 30000, maxConcurrent = 16 } = {}) {
    this.name = name || 'external-service';
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.maxConcurrent = maxConcurrent;
    this.state = 'closed';
    this.failures = 0;
    this.openedAt = 0;
    this.inFlight = 0;
  }

  status() {
    const now = Date.now();
    const effectiveState = this.state === 'open' && now - this.openedAt >= this.cooldownMs ? 'half-open' : this.state;
    return {
      name: this.name,
      state: effectiveState,
      failures: this.failures,
      inFlight: this.inFlight,
      maxConcurrent: this.maxConcurrent
    };
  }

  reset() {
    this.state = 'closed';
    this.failures = 0;
    this.openedAt = 0;
  }

  async exec(fn, { isFailure = err => !err?.status || err.status >= 500 } = {}) {
    if (this.maxConcurrent > 0 && this.inFlight >= this.maxConcurrent) {
      throw Object.assign(new Error(`${this.name} is busy. Please try again shortly.`), { status: 503, code: 'service.overloaded' });
    }
    if (this.state === 'open') {
      if (Date.now() - this.openedAt < this.cooldownMs) {
        throw Object.assign(new Error(`${this.name} is temporarily unavailable. Please retry shortly.`), { status: 503, code: 'circuit.open' });
      }
      this.state = 'half-open';
    }
    this.inFlight++;
    try {
      const result = await fn();
      this.reset();
      return result;
    } catch (error) {
      if (isFailure(error)) {
        this.failures++;
        if (this.state === 'half-open' || this.failures >= this.failureThreshold) {
          this.state = 'open';
          this.openedAt = Date.now();
        }
      }
      throw error;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }
}

export const razorpayBreaker = new CircuitBreaker({ name: 'Razorpay', failureThreshold: 5, cooldownMs: 20000, maxConcurrent: 16 });

export class FraudBlockedError extends Error {
  public readonly riskScore: number;
  public readonly reasons: string[];

  constructor(riskScore: number, reasons: string[]) {
    super("Transfer blocked by fraud detection");
    this.name = "FraudBlockedError";
    this.riskScore = riskScore;
    this.reasons = reasons;
  }
}

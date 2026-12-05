export const LIMITS = Object.freeze({ photoBytes: 1024 * 1024, maxDimension: 1024, maxDays: 90, maxMembers: 100,
  maxTeams: 10, maxTeamNameLength: 48, maxCommentLength: 280 });
export const MAX_JSON_UPLOAD = Math.ceil(LIMITS.photoBytes / 3) * 4 + 4096;

export class ChallengeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

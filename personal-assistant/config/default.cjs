const config = {
  mongodb: {
    connectionString: process.env.MONGODB_CONNSTRING,
  },
  slack: {
    appToken: null,
    signingSecret: null,
    token: null,
  },
  targetUserId: null,
  // The hourly exercise-plan DM (features/exercises/scheduler.ts). Off unless
  // EXERCISE_REMINDERS=true; /assistant still answers when called.
  exerciseReminders: process.env.EXERCISE_REMINDERS === 'true',
};
module.exports = config;

// UI copy shown by the app: starter prompts for the AI assistant and the dashboard. This is the ONLY content of this file.
//
// It is NOT fake company data. The fake documents, knowledge items, search results, graph nodes and sample AI
// answers that used to live here were never imported by any page (every screen loads real data from the API) and
// were removed. `mockData.test.js` fails if a fake dataset is added back or a page imports one.
//
// Imported by: Dashboard.jsx (promptSuggestions), AIAssistant.jsx (promptCards).

export const promptSuggestions = [
  "What decisions were made in last week's engineering meeting?",
  "Show me our authentication architecture.",
  "What are the current project priorities for Q1?",
  "Summarize the latest customer feedback themes.",
];

export const promptCards = [
  { title: "Summarize our latest project meeting", icon: "Calendar" },
  { title: "Find all documents related to authentication", icon: "ShieldCheck" },
  { title: "Explain our system architecture", icon: "Network" },
  { title: "What decisions were made recently?", icon: "History" },
];

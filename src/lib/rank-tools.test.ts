import { describe, it, expect } from "vitest";
import { rankTools } from "./rank-tools.js";
import { INTERNAL_CONFIG } from "../internal-config.js";
import type { RegisteredTool } from "../types.js";

function corpus(): RegisteredTool[] {
  const services: Record<string, Record<string, string>> = {
    "github-http": {
      create_issue: "Open a new issue in a repository",
      list_issues: "List issues in a repository, filtered by state or label",
      get_issue: "Fetch a single issue by number",
      update_issue: "Change an issue's title, body, state or labels",
      create_pull_request: "Open a pull request from a branch",
      list_pull_requests: "List pull requests in a repository",
      merge_pull_request: "Merge a pull request",
      list_repos: "List repositories for the authenticated user",
      search_code: "Search source code across repositories",
      create_comment: "Add a comment to an issue or pull request",
      list_commits: "List commits on a branch",
    },
    "slack-http": {
      post_message: "Send a message to a channel",
      list_channels: "List channels in the workspace",
      search_messages: "Search message history",
      invite_user: "Invite a user to a channel",
      upload_file: "Upload a file to a channel",
      add_reaction: "Add an emoji reaction to a message",
    },
    "stripe-http": {
      create_customer: "Create a new customer",
      list_customers: "List customers",
      create_invoice: "Create a draft invoice for a customer",
      refund_charge: "Refund a charge in full or in part",
      list_charges: "List recent charges",
      cancel_subscription: "Cancel a subscription",
    },
    "linear-graphql": {
      issueCreate: "Creates a new issue",
      issueUpdate: "Updates an issue",
      issueArchive: "Archives an issue",
      issues: "All issues",
      issueRelationCreate: "Creates a new issue relation",
      issueLabelCreate: "Creates a new label",
      projectCreate: "Creates a new project",
      projects: "All projects",
      commentCreate: "Creates a new comment",
      teams: "All teams",
      users: "All users for the organization",
    },
    "open-meteo-http": {
      get_forecast: "Weather forecast for a latitude and longitude",
      geocode: "Find coordinates for a city name",
    },
  };

  const tools: RegisteredTool[] = [];
  for (const [configId, entries] of Object.entries(services)) {
    for (const [name, description] of Object.entries(entries)) {
      tools.push({ configId, connectorConfig: { type: "internal" }, tool: { name, description, params: [] } });
    }
  }
  for (const tool of INTERNAL_CONFIG.tools) {
    tools.push({ configId: "heku", connectorConfig: { type: "internal" }, tool });
  }
  return tools;
}

const PAIRS: Array<[string, string]> = [
  ["create github issue", "github-http.create_issue"],
  ["open a bug in the repo", "github-http.create_issue"],
  ["show issues in repository", "github-http.list_issues"],
  ["close a github issue", "github-http.update_issue"],
  ["open a pull request", "github-http.create_pull_request"],
  ["merge PR pull request", "github-http.merge_pull_request"],
  ["my repositories", "github-http.list_repos"],
  ["find code", "github-http.search_code"],
  ["comment on a pull request", "github-http.create_comment"],
  ["commit history", "github-http.list_commits"],
  ["send a slack message", "slack-http.post_message"],
  ["message the team channel", "slack-http.post_message"],
  ["which channels exist", "slack-http.list_channels"],
  ["search slack history", "slack-http.search_messages"],
  ["add someone to a channel", "slack-http.invite_user"],
  ["share a file", "slack-http.upload_file"],
  ["react with emoji", "slack-http.add_reaction"],
  ["new stripe customer", "stripe-http.create_customer"],
  ["list customers", "stripe-http.list_customers"],
  ["bill a customer invoice", "stripe-http.create_invoice"],
  ["give money back refund", "stripe-http.refund_charge"],
  ["recent payments charges", "stripe-http.list_charges"],
  ["stop a subscription", "stripe-http.cancel_subscription"],
  ["linear create issue", "linear-graphql.issueCreate"],
  ["linear update issue", "linear-graphql.issueUpdate"],
  ["archive linear issue", "linear-graphql.issueArchive"],
  ["linear all issues", "linear-graphql.issues"],
  ["new project", "linear-graphql.projectCreate"],
  ["list projects", "linear-graphql.projects"],
  ["linear comment", "linear-graphql.commentCreate"],
  ["linear teams", "linear-graphql.teams"],
  ["weather for a city", "open-meteo-http.get_forecast"],
  ["coordinates of a city", "open-meteo-http.geocode"],
  ["install a config from the registry", "heku.registry_install"],
  ["delete config", "heku.delete_config"],
  ["add a tool to a config", "heku.add_tool"],
  ["set api token credential", "heku.auth_set"],
  ["which credentials are missing", "heku.auth_status"],
  ["server uptime health", "heku.server_status"],
  ["check for updates", "heku.registry_check_updates"],
  ["make a new config", "heku.create_config"],
  ["validate config", "heku.validate_config"],
];

describe("rankTools", () => {
  it("puts the right tool in the top 3 for at least 90% of queries", () => {
    const tools = corpus();
    const misses = PAIRS.flatMap(([query, expected]) => {
      const top = rankTools(tools, query).slice(0, 3).map((t) => `${t.configId}.${t.tool.name}`);
      return top.includes(expected) ? [] : [`${query} → wanted ${expected}, got ${top.join(", ") || "nothing"}`];
    });
    console.log(`[rank] ${PAIRS.length - misses.length}/${PAIRS.length} in top 3\n${misses.join("\n")}`);
    expect(misses.length).toBeLessThanOrEqual(Math.floor(PAIRS.length * 0.1));
  });

  it("returns nothing when no word matches", () => {
    expect(rankTools(corpus(), "zzzz qqqq")).toEqual([]);
  });
});

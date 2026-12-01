export const toolTypeLabels = {
  web_search_call: 'Web search', file_search_call: 'File search', function_call: 'Function',
  code_interpreter_call: 'Code interpreter', mcp_call: 'MCP', mcp_approval_request: 'MCP approval',
  custom_tool_call: 'Custom tool', computer_call: 'Computer use', image_generation_call: 'Image generation',
  local_shell_call: 'Local shell', shell_call: 'Shell', apply_patch_call: 'Apply patch', tool_search_call: 'Tool search',
  bing_grounding_call: 'Grounding with Bing Search', bing_custom_search_preview_call: 'Bing Custom Search',
  azure_ai_search_call: 'Azure AI Search', sharepoint_grounding_preview_call: 'SharePoint grounding',
  openapi_call: 'OpenAPI', azure_function_call: 'Azure Functions', browser_automation_preview_call: 'Browser automation',
  fabric_dataagent_preview_call: 'Fabric data agent', a2a_preview_call: 'A2A agent',
  memory_search_call: 'Memory search', memory_command_preview_call: 'Memory command',
};

export const toolStatusLabels = {
  requested: 'Requested', 'approval-required': 'Approval required', 'result-returned': 'Result returned', queued: 'Queued',
  in_progress: 'In progress', searching: 'Searching', interpreting: 'Interpreting',
  generating: 'Generating', completed: 'Completed', incomplete: 'Incomplete', failed: 'Failed', cancelled: 'Cancelled',
};

export const webSearchActionLabels = {
  search: 'Search the web', open_page: 'Open a page', find_in_page: 'Find text on a page',
};

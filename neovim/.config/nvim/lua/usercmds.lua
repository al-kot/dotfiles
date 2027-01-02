local state_file = vim.fn.stdpath("state") .. "/background.txt"

vim.api.nvim_create_user_command("DarkMode", function()
    local mode = ""
    if vim.o.background == "dark" then
        mode = "light"
    else
        mode = "dark"
    end
    vim.api.nvim_set_option_value('background', mode, {})
    vim.fn.writefile({ mode }, state_file)
end)

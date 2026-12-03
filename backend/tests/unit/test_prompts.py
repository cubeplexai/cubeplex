from cubeplex.prompts.sandbox import SANDBOX_PROMPT_TEMPLATE, build_sandbox_prompt
from cubeplex.prompts.skills import SKILLS_PROMPT_TEMPLATE
from cubeplex.prompts.subagents import SUBAGENT_PROMPT
from cubeplex.prompts.system import BASE_SYSTEM_PROMPT
from cubeplex.sandbox.base import SandboxCapabilities


def test_all_prompts_are_non_empty_strings():
    for prompt in [
        BASE_SYSTEM_PROMPT,
        SANDBOX_PROMPT_TEMPLATE,
        SUBAGENT_PROMPT,
        SKILLS_PROMPT_TEMPLATE,
    ]:
        assert isinstance(prompt, str)
        assert len(prompt.strip()) > 50


def test_template_prompts_have_expected_placeholders():
    """Template prompts must contain their expected placeholders."""
    assert "{workdir}" in SANDBOX_PROMPT_TEMPLATE
    assert "{skills_list}" in SKILLS_PROMPT_TEMPLATE


def test_skills_prompt_resolves_overlapping_candidates_before_acting():
    rendered = SKILLS_PROMPT_TEMPLATE.format(skills_list="- `one`\n- `two`")
    normalized = " ".join(rendered.split())

    assert "smallest plausible set" in normalized
    assert "choose one primary workflow" in normalized
    assert "Do not load every available skill" in normalized


def test_skills_prompt_reloads_relevant_skills_after_compaction():
    rendered = SKILLS_PROMPT_TEMPLATE.format(skills_list="- `deep-research`")
    normalized = " ".join(rendered.split())

    assert "Previously loaded skill" in normalized
    assert "full instructions are no longer visible" in normalized
    assert "load_skill" in normalized


def test_non_template_prompts_have_no_placeholders():
    """Prompts used directly (not as templates) must have no unformatted {} placeholders."""
    for prompt in [BASE_SYSTEM_PROMPT, SUBAGENT_PROMPT]:
        assert "{" not in prompt


def test_system_prompt_mentions_tools():
    assert "tool" in BASE_SYSTEM_PROMPT.lower()


def test_subagent_prompt_explains_parallel_independence_and_dependency_order():
    normalized = " ".join(SUBAGENT_PROMPT.split())

    assert "same assistant response run concurrently" in normalized
    assert "If task B needs task A's result" in normalized
    assert "Do not make several workers independently discover the same source" in normalized


def test_subagent_prompt_stays_concise():
    assert len(SUBAGENT_PROMPT.split()) <= 250


def test_sandbox_prompt_mentions_execute():
    rendered = SANDBOX_PROMPT_TEMPLATE.format(workdir="/root")
    assert "execute" in rendered.lower()


def test_sandbox_prompt_does_not_recommend_ampersand_background():
    rendered = SANDBOX_PROMPT_TEMPLATE.format(workdir="/root")
    assert "cmd &" not in rendered
    assert "background=true" in rendered
    assert "kill_execute" in rendered
    assert "monitor" in rendered
    assert "wait_for_tasks" in rendered


def test_sandbox_prompt_includes_workdir():
    rendered = SANDBOX_PROMPT_TEMPLATE.format(workdir="/my/workdir")
    assert "/my/workdir" in rendered


def test_sandbox_prompt_keeps_tool_names_out_of_the_codemode_section():
    """Tool names change per workspace. The prompt may only teach the SDK."""
    first = SANDBOX_PROMPT_TEMPLATE.format(workdir="/work")
    second = SANDBOX_PROMPT_TEMPLATE.format(workdir="/work")
    assert first == second
    assert "from cubeplex_context import tools" in first
    assert "import tools, llm" not in first
    assert "llm.generate" not in first
    assert "llm.classify" not in first
    assert "from cubeplex_context import classify, generate" in first
    assert "/workspace/.codemode/tools.pyi" in first
    assert "tools.<name>" in first
    assert "linear__" not in first
    assert "notion__" not in first


def test_sandbox_prompt_omits_codemode_when_the_flag_is_off():
    caps = SandboxCapabilities(background=True, persistent_volume=True)
    disabled = build_sandbox_prompt("/work", caps, codemode=False)
    assert "cubeplex_context" not in disabled
    assert "tools.pyi" not in disabled
    assert disabled == build_sandbox_prompt("/work", caps, codemode=False)
